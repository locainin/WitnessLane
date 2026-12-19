// The callback reenters a recursive mutex on the owning thread

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t first;
extern void enter(void);

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(void) {
    require_success(pthread_mutex_lock(&first));
    require_success(pthread_mutex_unlock(&first));
}

int main(void) {
    pthread_mutexattr_t attr;
    require_success(pthread_mutexattr_init(&attr));
    require_success(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE));
    require_success(pthread_mutex_init(&first, &attr));
    require_success(pthread_mutexattr_destroy(&attr));
    require_success(pthread_mutex_lock(&first));
    enter();
    require_success(pthread_mutex_unlock(&first));
    require_success(pthread_mutex_destroy(&first));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn nested();
}

/// # Safety
/// The caller must hold the outer lock until the callback returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn enter() {
    // SAFETY: the synchronous callback runs on the owning thread
    unsafe { nested() }
}
*/
