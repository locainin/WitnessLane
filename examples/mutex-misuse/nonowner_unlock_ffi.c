// Holds an error-checking mutex on the C main thread
// Sends one live mutex pointer to a Rust callback on another thread
// Uses the defined EPERM rejection as the invalid-operation oracle

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

struct UnlockJob {
    // The pointer remains owned and locked by the main thread
    pthread_mutex_t *mutex;
    // The join makes this worker result safe to read without atomics
    int result;
};

extern int lb_nonowner_unlock(void *mutex);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *attempt_unlock(void *argument) {
    struct UnlockJob *job = argument;

    // ERRORCHECK defines this non-owner attempt as a rejected operation
    job->result = lb_nonowner_unlock(job->mutex);
    return NULL;
}

int main(void) {
    pthread_mutex_t mutex;
    pthread_mutexattr_t attributes;
    pthread_t worker;
    struct UnlockJob job = {&mutex, 0};

    // ERRORCHECK converts a non-owner unlock from undefined behavior to EPERM
    require_success(pthread_mutexattr_init(&attributes));
    require_success(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK));
    require_success(pthread_mutex_init(&mutex, &attributes));
    require_success(pthread_mutexattr_destroy(&attributes));
    require_success(pthread_mutex_lock(&mutex));

    // The worker crosses into Rust while main remains the recorded owner
    require_success(pthread_create(&worker, NULL, attempt_unlock, &job));
    require_success(pthread_join(worker, NULL));
    if (job.result != EPERM) abort();

    // The rejected attempt preserves ownership for the main thread
    require_success(pthread_mutex_unlock(&mutex));
    require_success(pthread_mutex_destroy(&mutex));
    printf("nonowner=%d\n", job.result);
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    #[link_name = "pthread_mutex_unlock"]
    fn pthread_unlock(mutex: *mut c_void) -> c_int;
}

/// Attempts one unlock and returns the native status unchanged
///
/// # Safety
/// `mutex` must name a live initialized pthread mutex throughout this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_nonowner_unlock(mutex: *mut c_void) -> c_int {
    // The error-checking mode makes the non-owner attempt defined and observable
    unsafe { pthread_unlock(mutex) }
}
*/
