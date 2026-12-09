// C keeps the mutex alive while Rust attempts each operation
// ERRORCHECK and RECURSIVE mutexes return errors without changing ownership

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern int rust_attempt(void *mutex, int relock, int control);
extern int rust_probe(void *mutex, void *busy, int control, int *busy_result);

enum scenario { RELOCK, FOREIGN, RELEASED, RECURSIVE, GENERATIONS, NOISE };

struct job {
    pthread_mutex_t *mutex;
    pthread_mutex_t *busy;
    int control;
    int result;
    int busy_result;
};

static void require(int status) {
    if (status != 0) abort();
}

int c_bridge(void *mutex, int control) {
    return rust_attempt(mutex, 0, control);
}

static void *worker(void *argument) {
    struct job *job = argument;
    // The owner joins this worker before the mutex storage goes away
    job->result = job->busy ? rust_probe(job->mutex, job->busy, job->control, &job->busy_result)
                            : rust_attempt(job->mutex, 0, job->control);
    return NULL;
}

static int run_generations(int control) {
    pthread_mutex_t mutex;
    pthread_mutexattr_t attr;
    int results[2];
    require(pthread_mutexattr_init(&attr));
    require(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    for (int generation = 0; generation < 2; generation++) {
        require(pthread_mutex_init(&mutex, &attr));
        require(pthread_mutex_lock(&mutex));
        // The second lifetime is unlocked before the same worker operation
        if (control || generation == 1) require(pthread_mutex_unlock(&mutex));
        pthread_t thread;
        struct job job = { &mutex, NULL, control, -1, -1 };
        require(pthread_create(&thread, NULL, worker, &job));
        require(pthread_join(thread, NULL));
        results[generation] = job.result;
        if (job.result != (control ? 0 : EPERM)) return 3;
        if (!control && generation == 0) require(pthread_mutex_unlock(&mutex));
        // Destruction closes this lifetime before the same storage is initialized again
        require(pthread_mutex_destroy(&mutex));
    }
    require(pthread_mutexattr_destroy(&attr));
    printf("scenario=generations control=%d result=%d,%d\n", control, results[0], results[1]);
    return 0;
}

static int run_noise(int control) {
    pthread_mutex_t mutex;
    pthread_mutex_t busy;
    pthread_mutexattr_t attr;
    require(pthread_mutexattr_init(&attr));
    require(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    require(pthread_mutex_init(&mutex, &attr));
    require(pthread_mutex_init(&busy, &attr));
    require(pthread_mutexattr_destroy(&attr));
    require(pthread_mutex_lock(&mutex));
    require(pthread_mutex_lock(&busy));
    if (control) require(pthread_mutex_unlock(&mutex));
    pthread_t thread;
    struct job job = { &mutex, &busy, control, -1, -1 };
    require(pthread_create(&thread, NULL, worker, &job));
    require(pthread_join(thread, NULL));
    if (job.result != (control ? 0 : EPERM) || job.busy_result != EBUSY) return 3;
    if (!control) require(pthread_mutex_unlock(&mutex));
    require(pthread_mutex_unlock(&busy));
    require(pthread_mutex_destroy(&mutex));
    require(pthread_mutex_destroy(&busy));
    printf("scenario=noise control=%d result=%d busy=%d\n", control, job.result, job.busy_result);
    return 0;
}

int main(void) {
    const char *name = getenv("WL_SCENARIO");
    const char *selection = getenv("WL_CONTROL");
    if (!name || !selection || (strcmp(selection, "0") != 0 && strcmp(selection, "1") != 0)) return 2;
    enum scenario scenario;
    if (strcmp(name, "relock") == 0) scenario = RELOCK;
    else if (strcmp(name, "foreign") == 0) scenario = FOREIGN;
    else if (strcmp(name, "released") == 0) scenario = RELEASED;
    else if (strcmp(name, "recursive") == 0) scenario = RECURSIVE;
    else if (strcmp(name, "generations") == 0) scenario = GENERATIONS;
    else if (strcmp(name, "noise") == 0) scenario = NOISE;
    else return 2;
    int control = strcmp(selection, "1") == 0;
    if (scenario == GENERATIONS) return run_generations(control);
    if (scenario == NOISE) return run_noise(control);
    pthread_mutex_t mutex;
    pthread_mutexattr_t attr;
    require(pthread_mutexattr_init(&attr));
    require(pthread_mutexattr_settype(&attr, scenario == RECURSIVE ? PTHREAD_MUTEX_RECURSIVE : PTHREAD_MUTEX_ERRORCHECK));
    require(pthread_mutex_init(&mutex, &attr));
    require(pthread_mutexattr_destroy(&attr));
    require(pthread_mutex_lock(&mutex));
    if (scenario == RECURSIVE) require(pthread_mutex_lock(&mutex));

    // Controls release every owned level before the other language acquires
    if (control || scenario == RELEASED) {
        require(pthread_mutex_unlock(&mutex));
        if (scenario == RECURSIVE) require(pthread_mutex_unlock(&mutex));
    }
    int result;
    if (scenario == FOREIGN || scenario == RECURSIVE) {
        pthread_t thread;
        struct job job = { &mutex, NULL, control, -1, -1 };
        require(pthread_create(&thread, NULL, worker, &job));
        require(pthread_join(thread, NULL));
        result = job.result;
    } else {
        result = rust_attempt(&mutex, scenario == RELOCK, control);
    }
    int expected = control ? 0 : (scenario == RELOCK ? EDEADLK : EPERM);
    if (result != expected) return 3;

    // A rejected operation leaves the original ownership intact
    if (!control && scenario != RELEASED) {
        require(pthread_mutex_unlock(&mutex));
        if (scenario == RECURSIVE) require(pthread_mutex_unlock(&mutex));
    }
    require(pthread_mutex_destroy(&mutex));
    printf("scenario=%s control=%d result=%d\n", name, control, result);
    return 0;
}

/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_trylock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
    fn c_bridge(mutex: *mut c_void, control: c_int) -> c_int;
}

/// # Safety
/// The caller must retain the initialized mutex until this function returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_attempt(mutex: *mut c_void, relock: c_int, control: c_int) -> c_int {
    if mutex.is_null() { return -1; }
    if relock != 0 {
        // SAFETY: C keeps the initialized mutex live throughout this call
        let result = unsafe { pthread_mutex_lock(mutex) };
        if result == 0 {
            // SAFETY: A successful lock gives this thread ownership
            if unsafe { pthread_mutex_unlock(mutex) } != 0 { return -2; }
        }
        return result;
    }
    if control != 0 {
        // SAFETY: The owner released the mutex before the control starts
        if unsafe { pthread_mutex_lock(mutex) } != 0 { return -3; }
    }
    // SAFETY: ERRORCHECK and RECURSIVE define rejection for a non-owner
    unsafe { pthread_mutex_unlock(mutex) }
}

/// # Safety
/// Both initialized mutexes and the result pointer must outlive this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_probe(mutex: *mut c_void, busy: *mut c_void, control: c_int, busy_result: *mut c_int) -> c_int {
    if mutex.is_null() || busy.is_null() || busy_result.is_null() { return -1; }
    // SAFETY: C keeps both mutexes live while the worker runs
    let status = unsafe { pthread_mutex_trylock(busy) };
    // SAFETY: The caller supplies writable result storage for the whole call
    unsafe { *busy_result = status; }
    if status == 0 {
        // SAFETY: A successful trylock gives this thread ownership
        if unsafe { pthread_mutex_unlock(busy) } != 0 { return -2; }
        return -4;
    }
    // SAFETY: C keeps the primary mutex live through the callback
    unsafe { c_bridge(mutex, control) }
}
*/
