// Rejects an error-checking relock across the C to Rust boundary
// Keeps the original ownership until the rejected call returns

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

// Static storage keeps this mutex alive through its complete lifetime
static pthread_mutex_t checked_mutex;

extern int lb_errorcheck_relock(void *mutex);

static void require_success(int status) {
    if (status != 0) abort();
}

int main(void) {
    pthread_mutexattr_t attributes;

    // ERRORCHECK returns EDEADLK when the owner tries to lock again
    require_success(pthread_mutexattr_init(&attributes));
    require_success(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK));
    require_success(pthread_mutex_init(&checked_mutex, &attributes));
    require_success(pthread_mutexattr_destroy(&attributes));
    require_success(pthread_mutex_lock(&checked_mutex));

    // Rust makes the second request on the same owning thread
    const int status = lb_errorcheck_relock(&checked_mutex);
    if (status != EDEADLK) abort();

    // The rejected request leaves the first ownership intact
    require_success(pthread_mutex_unlock(&checked_mutex));
    require_success(pthread_mutex_destroy(&checked_mutex));
    printf("relock=%d\n", status);
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
}

/// Attempts the second lock without changing the calling thread
///
/// # Safety
/// `mutex` must point to a live error-checking mutex owned by this thread
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_errorcheck_relock(mutex: *mut c_void) -> c_int {
    // SAFETY: the caller retains the initialized mutex and owns its first lock
    unsafe { pthread_mutex_lock(mutex) }
}
*/
