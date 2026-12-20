// Releases a recursive mutex fully before one foreign extra unlock
// Uses the defined EPERM rejection as the invalid-operation oracle

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

// Static storage keeps both recursive levels in one mutex lifetime
static pthread_mutex_t recursive_mutex;

extern int lb_recursive_overunlock(void *mutex);

static void require_success(int status) {
    if (status != 0) abort();
}

int main(void) {
    pthread_mutexattr_t attributes;

    // Recursive mode permits two locks by the same thread
    require_success(pthread_mutexattr_init(&attributes));
    require_success(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_RECURSIVE));
    require_success(pthread_mutex_init(&recursive_mutex, &attributes));
    require_success(pthread_mutexattr_destroy(&attributes));
    require_success(pthread_mutex_lock(&recursive_mutex));
    require_success(pthread_mutex_lock(&recursive_mutex));

    // Both successful releases must precede the foreign extra attempt
    require_success(pthread_mutex_unlock(&recursive_mutex));
    require_success(pthread_mutex_unlock(&recursive_mutex));
    const int status = lb_recursive_overunlock(&recursive_mutex);
    if (status != EPERM) abort();

    // The rejected extra release leaves the unlocked mutex ready for cleanup
    require_success(pthread_mutex_destroy(&recursive_mutex));
    printf("overunlock=%d\n", status);
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
}

/// Attempts one release after the recursive ownership has ended
///
/// # Safety
/// `mutex` must point to a live unlocked recursive pthread mutex
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_recursive_overunlock(mutex: *mut c_void) -> c_int {
    // SAFETY: recursive mode defines the extra release as an EPERM rejection
    unsafe { pthread_mutex_unlock(mutex) }
}
*/
