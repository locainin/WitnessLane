// Check implicit ownership changes on timeout and deferred cancellation
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <semaphore.h>
#include <stdlib.h>
#include <time.h>

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static sem_t ready;

static void release(void *mutex) {
    if (pthread_mutex_unlock(mutex)) abort();
}

static void *waiter(void *unused) {
    (void)unused;
    if (pthread_mutex_lock(&gate)) abort();
    pthread_cleanup_push(release, &gate);
    if (sem_post(&ready)) abort();
    // A spurious wakeup must not let the worker escape cancellation
    for (;;) {
        if (pthread_cond_wait(&changed, &gate)) abort();
    }
    pthread_cleanup_pop(1);
    return NULL;
}

int main(void) {
    const struct timespec expired = {0, 0};
    if (pthread_mutex_lock(&gate)) abort();
    errno = EDOM;
    if (pthread_cond_timedwait(&changed, &gate, &expired) != ETIMEDOUT || errno != EDOM) abort();
    if (pthread_cond_clockwait(&changed, &gate, CLOCK_MONOTONIC, &expired) != ETIMEDOUT || errno != EDOM) abort();
    if (pthread_mutex_unlock(&gate)) abort();

    pthread_t worker;
    if (sem_init(&ready, 0, 0)) abort();
    if (pthread_create(&worker, NULL, waiter, NULL)) abort();
    if (sem_wait(&ready)) abort();
    // Acquiring the gate proves the worker released it inside the wait
    if (pthread_mutex_lock(&gate)) abort();
    if (pthread_cancel(worker)) abort();
    if (pthread_mutex_unlock(&gate)) abort();
    void *result;
    if (pthread_join(worker, &result) || result != PTHREAD_CANCELED) abort();
    return sem_destroy(&ready);
}
