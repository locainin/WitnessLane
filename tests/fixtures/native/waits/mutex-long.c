// Builds a long, valid mutex history before a two-thread wait
// Uses separate locks and a barrier to arrange the blocked control
// Joins both workers when the same lock order is used

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static pthread_mutex_t warm = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t parked = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t left;
static pthread_mutex_t right;
static pthread_barrier_t gate;
static int blocked;
static int recursive;

struct Pair { pthread_mutex_t *first; pthread_mutex_t *second; };

static void check(int status) {
    if (status != 0) abort();
}

// No worker waits on this lock, which remains held until process exit
static void *leave_locked(void *unused) {
    (void)unused;
    check(pthread_mutex_lock(&parked));
    return NULL;
}

static void *worker(void *argument) {
    struct Pair *pair = argument;
    check(pthread_mutex_lock(pair->first));
    if (recursive) {
        check(pthread_mutex_lock(pair->first));
        check(pthread_mutex_unlock(pair->first));
    }
    if (blocked) {
        int status = pthread_barrier_wait(&gate);
        if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    }
    check(pthread_mutex_lock(pair->second));
    check(pthread_mutex_unlock(pair->second));
    check(pthread_mutex_unlock(pair->first));
    return NULL;
}

int main(void) {
    blocked = getenv("WL_CYCLE") != NULL;
    for (unsigned i = 0; i < 700; i++) {
        check(pthread_mutex_lock(&warm));
        check(pthread_mutex_unlock(&warm));
    }
    pthread_t retired;
    check(pthread_create(&retired, NULL, leave_locked, NULL));
    check(pthread_join(retired, NULL));
    const char *mode = getenv("WL_MUTEX_MODE");
    pthread_mutexattr_t attributes;
    if (mode != NULL) {
        recursive = strcmp(mode, "recursive") == 0;
        check(pthread_mutexattr_init(&attributes));
        check(pthread_mutexattr_settype(&attributes, recursive ? PTHREAD_MUTEX_RECURSIVE : PTHREAD_MUTEX_ERRORCHECK));
    }
    check(pthread_mutex_init(&left, mode == NULL ? NULL : &attributes));
    check(pthread_mutex_init(&right, mode == NULL ? NULL : &attributes));
    if (mode != NULL) check(pthread_mutexattr_destroy(&attributes));
    if (blocked) check(pthread_barrier_init(&gate, NULL, 2));
    struct Pair first = { &left, &right };
    struct Pair second = blocked ? (struct Pair){ &right, &left } : (struct Pair){ &left, &right };
    pthread_t a, b;
    check(pthread_create(&a, NULL, worker, &first));
    check(pthread_create(&b, NULL, worker, &second));
    check(pthread_join(a, NULL));
    check(pthread_join(b, NULL));
    check(pthread_mutex_destroy(&left));
    check(pthread_mutex_destroy(&right));
    if (blocked) check(pthread_barrier_destroy(&gate));
    puts("workers joined");
    return EXIT_SUCCESS;
}
