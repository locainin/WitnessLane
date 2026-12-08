#define _POSIX_C_SOURCE 200809L
#include <pthread.h>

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

static void *worker(void *arg) {
    (void)arg;
    take_two(pthread_mutex_lock, &b, &a);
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
