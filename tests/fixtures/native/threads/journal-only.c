#define _XOPEN_SOURCE 700
#include "locks.h"

#include <pthread.h>

static pthread_mutex_t mutex;
static pthread_barrier_t barrier;
static char worker_error;

static void *worker(void *unused) {
    (void)unused;
    (void)pthread_barrier_wait(&barrier);
    if (witness_mutex_lock(&mutex, "lock") != 0) return &worker_error;
    if (witness_mutex_unlock(&mutex, "unlock") != 0) return &worker_error;
    return NULL;
}

int main(void) {
    pthread_t unknown, known;
    if (pthread_barrier_init(&barrier, NULL, 3) != 0) return 7;
    if (witness_mutex_init(&mutex, NULL, "init") != 0) return 1;
    if (pthread_create(&unknown, NULL, worker, NULL) != 0) return 2;
    if (witness_thread_create(&known, NULL, worker, NULL, "create") != 0) return 3;
    (void)pthread_barrier_wait(&barrier);
    void *result = NULL;
    if (pthread_join(unknown, &result) != 0 || result != NULL) return 4;
    if (witness_thread_join(known, &result, "join") != 0 || result != NULL) return 5;
    if (witness_mutex_destroy(&mutex, "destroy") != 0) return 6;
    if (pthread_barrier_destroy(&barrier) != 0) return 8;
    return 0;
}
