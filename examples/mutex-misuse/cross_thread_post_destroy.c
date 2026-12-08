// C worker destroys a mutex and Rust FFI then attempts to lock it across a callback
#include <pthread.h>
#include <stdlib.h>

extern int rust_trigger_post_destroy(int (*lock_cb)(void));

static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;

static int c_lock_destroyed(void) {
    int r = pthread_mutex_lock(&m);
    if (r == 0) pthread_mutex_unlock(&m);
    return r;
}

static void *destroyer(void *arg) {
    (void)arg;
    if (pthread_mutex_destroy(&m) != 0) abort();
    return NULL;
}

int main(void) {
    pthread_t t;
    if (pthread_create(&t, NULL, destroyer, NULL) != 0) abort();
    if (pthread_join(t, NULL) != 0) abort();
    // Use after destroy triggered across Rust FFI after thread join
    (void)rust_trigger_post_destroy(c_lock_destroyed);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub extern "C" fn rust_trigger_post_destroy(lock_cb: extern "C" fn() -> i32) -> i32 {
    lock_cb()
}
*/
