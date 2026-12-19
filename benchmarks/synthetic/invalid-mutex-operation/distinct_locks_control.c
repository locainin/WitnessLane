// The callback takes a different lock while the caller holds an error-checking mutex

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t first;
static pthread_mutex_t second = PTHREAD_MUTEX_INITIALIZER;
extern void enter(void);

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(void) {
    require_success(pthread_mutex_lock(&second));
    require_success(pthread_mutex_unlock(&second));
}

int main(void) {
    pthread_mutexattr_t attr;
    require_success(pthread_mutexattr_init(&attr));
    require_success(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    require_success(pthread_mutex_init(&first, &attr));
    require_success(pthread_mutexattr_destroy(&attr));
    require_success(pthread_mutex_lock(&first));
    enter();
    require_success(pthread_mutex_unlock(&first));
    require_success(pthread_mutex_destroy(&first));
    require_success(pthread_mutex_destroy(&second));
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
