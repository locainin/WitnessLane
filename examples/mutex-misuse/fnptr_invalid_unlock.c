// Non-owner worker invokes C pthread_mutex_unlock via a function pointer through Rust FFI
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>

typedef int (*unlock_fn)(pthread_mutex_t *);

extern int rust_invoke_unlock(unlock_fn fn, pthread_mutex_t *m);

static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t b1, b2;

static void *bad_unlocker(void *arg) {
    unlock_fn fn = (unlock_fn)arg;
    pthread_barrier_wait(&b1);
    (void)rust_invoke_unlock(fn, &m);
    pthread_barrier_wait(&b2);
    return NULL;
}

int main(void) {
    pthread_barrier_init(&b1, NULL, 2);
    pthread_barrier_init(&b2, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, bad_unlocker, (void *)pthread_mutex_unlock);
    pthread_mutex_lock(&m);
    pthread_barrier_wait(&b1);
    pthread_barrier_wait(&b2);
    pthread_mutex_unlock(&m);
    pthread_join(t, NULL);
    pthread_barrier_destroy(&b1);
    pthread_barrier_destroy(&b2);
    return 0;
}

/*
use std::ffi::c_void;

#[unsafe(no_mangle)]
pub extern "C" fn rust_invoke_unlock(
    unlock: extern "C" fn(*mut c_void) -> i32,
    mutex: *mut c_void,
) -> i32 {
    unlock(mutex)
}
*/
