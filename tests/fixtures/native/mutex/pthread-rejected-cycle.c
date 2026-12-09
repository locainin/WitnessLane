// Retains a rejected unlock before an independent mutex wait cycle
// Uses an error-checking mutex for the defined rejection
// The ordinary control runs both later lock orders without blocking

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

static pthread_mutex_t first;
static pthread_mutex_t second;
static pthread_barrier_t gate;
static int blocked;

struct Unlock { pthread_mutex_t *mutex; int result; };
struct Pair { pthread_mutex_t *first; pthread_mutex_t *second; };

static void check(int result) {
    if (result != 0) abort();
}

static void *reject(void *argument) {
    struct Unlock *job = argument;
    job->result = pthread_mutex_unlock(job->mutex);
    return NULL;
}

static void *work(void *argument) {
    struct Pair *pair = argument;
    check(pthread_mutex_lock(pair->first));
    if (blocked) {
        int result = pthread_barrier_wait(&gate);
        if (result != 0 && result != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    }
    check(pthread_mutex_lock(pair->second));
    check(pthread_mutex_unlock(pair->second));
    check(pthread_mutex_unlock(pair->first));
    return NULL;
}

int main(void) {
    pthread_mutex_t checked;
    pthread_mutexattr_t attr;
    pthread_t rejecter;
    struct Unlock job = { &checked, 0 };
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&checked, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&checked));
    check(pthread_create(&rejecter, NULL, reject, &job));
    check(pthread_join(rejecter, NULL));
    if (job.result != EPERM) abort();
    check(pthread_mutex_unlock(&checked));
    check(pthread_mutex_destroy(&checked));

    blocked = getenv("WL_CYCLE") != NULL;
    check(pthread_mutex_init(&first, NULL));
    check(pthread_mutex_init(&second, NULL));
    if (blocked) check(pthread_barrier_init(&gate, NULL, 2));
    struct Pair left = { &first, &second };
    struct Pair right = blocked ? (struct Pair){ &second, &first } : (struct Pair){ &first, &second };
    pthread_t a, b;
    check(pthread_create(&a, NULL, work, &left));
    check(pthread_create(&b, NULL, work, &right));
    check(pthread_join(a, NULL));
    check(pthread_join(b, NULL));
    check(pthread_mutex_destroy(&first));
    check(pthread_mutex_destroy(&second));
    if (blocked) check(pthread_barrier_destroy(&gate));
    puts("workers joined");
    return EXIT_SUCCESS;
}
