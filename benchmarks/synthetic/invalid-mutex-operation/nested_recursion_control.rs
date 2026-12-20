//! Rust holds the recursive C mutex across a second acquisition on the same thread

unsafe extern "C" {
    fn lock_outer();
    fn nested();
    fn release_outer();
}

fn main() {
    // SAFETY: all three calls run once on the same thread while the outer lock is live
    unsafe {
        lock_outer();
        nested();
        release_outer();
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t first;

static void require_success(int status) {
    if (status != 0) abort();
}

void nested(void) {
    require_success(pthread_mutex_lock(&first));
    require_success(pthread_mutex_unlock(&first));
}

void lock_outer(void) {
    pthread_mutexattr_t attr;
    require_success(pthread_mutexattr_init(&attr));
    require_success(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE));
    require_success(pthread_mutex_init(&first, &attr));
    require_success(pthread_mutexattr_destroy(&attr));
    require_success(pthread_mutex_lock(&first));
}

void release_outer(void) {
    require_success(pthread_mutex_unlock(&first));
    require_success(pthread_mutex_destroy(&first));
}
*/
