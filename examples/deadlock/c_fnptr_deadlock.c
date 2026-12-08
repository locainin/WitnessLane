// C function-pointer mutex acquisition deadlocks with a Rust FFI callback worker
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>

extern void rust_reverse_lock_entry(void (*cb)(void));

static pthread_mutex_t a = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t b = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t bar;

typedef int (*lock_fn)(pthread_mutex_t *);

static void take_two(lock_fn fn, pthread_mutex_t *first, pthread_mutex_t *second) {
    fn(first);
    pthread_barrier_wait(&bar);
    fn(second);
    pthread_mutex_unlock(second);
    pthread_mutex_unlock(first);
}

static void c_take_reverse(void) {
    take_two(pthread_mutex_lock, &b, &a);
}

static void *worker(void *arg) {
    (void)arg;
    rust_reverse_lock_entry(c_take_reverse);
    return NULL;
}

int main(void) {
    pthread_barrier_init(&bar, NULL, 2);
    pthread_t t;
    pthread_create(&t, NULL, worker, NULL);
    take_two(pthread_mutex_lock, &a, &b);
    pthread_join(t, NULL);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub extern "C" fn rust_reverse_lock_entry(cb: extern "C" fn()) {
    cb();
}
*/
