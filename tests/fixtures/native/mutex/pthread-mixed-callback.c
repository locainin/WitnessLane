// Calls a Rust pthread operation from a C-created worker
// Keeps the error-checking mutex owned until the worker returns
// Runs the same callback after a valid acquisition in control mode

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

extern int rust_attempt(void *mutex);
struct Job { pthread_mutex_t *mutex; int control; int result; };

static void check(int status) {
    if (status != 0) abort();
}

static void *worker(void *argument) {
    struct Job *job = argument;
    if (job->control) check(pthread_mutex_lock(job->mutex));
    job->result = rust_attempt(job->mutex);
    return NULL;
}

int main(void) {
    const int control = getenv("WL_CONTROL") != NULL;
    pthread_mutex_t mutex;
    pthread_mutexattr_t attr;
    pthread_t thread;
    struct Job job = { &mutex, control, -1 };
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&mutex, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&mutex));
    if (control) check(pthread_mutex_unlock(&mutex));
    check(pthread_create(&thread, NULL, worker, &job));
    check(pthread_join(thread, NULL));
    if (!control) check(pthread_mutex_unlock(&mutex));
    check(pthread_mutex_destroy(&mutex));
    if (job.result != (control ? 0 : EPERM)) abort();
    printf("callback status=%d\n", job.result);
    return EXIT_SUCCESS;
}

/* RUST
use std::ffi::{c_int, c_void};

unsafe extern "C" {
    #[link_name = "pthread_mutex_unlock"]
    fn native_unlock(mutex: *mut c_void) -> c_int;
}

#[unsafe(no_mangle)]
pub extern "C" fn rust_attempt(mutex: *mut c_void) -> c_int {
    // The caller keeps the initialized mutex alive through the call
    unsafe { native_unlock(mutex) } // CASE_ATTEMPT
}
END RUST */
