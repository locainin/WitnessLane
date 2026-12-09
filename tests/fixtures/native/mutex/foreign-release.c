// Models a rejected foreign unlock without invoking undefined pthread behavior
// Keeps the real owner in control of the normal mutex throughout the test
// Checks that the recorder does not create an ownership handoff for the caller

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include "locks.h"

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_t owner;
static int worker_result;

int __real_pthread_mutex_unlock(pthread_mutex_t *mutex);
int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    if (mutex == &lock && !pthread_equal(pthread_self(), owner)) return EPERM;
    return __real_pthread_mutex_unlock(mutex);
}

static void *worker(void *unused) {
    (void)unused;
    worker_result = witness_mutex_unlock_default(&lock, "foreign-release");
    return NULL;
}

int main(void) {
    pthread_t thread;
    owner = pthread_self();
    if (witness_mutex_lock_default(&lock, "owner-lock") != 0 ||
        pthread_create(&thread, NULL, worker, NULL) != 0 || pthread_join(thread, NULL) != 0 ||
        witness_mutex_unlock_default(&lock, "owner-release") != 0 ||
        witness_mutex_destroy(&lock, "destroy") != 0) return EXIT_FAILURE;
    printf("rejected=%d\n", worker_result);
    return worker_result == EPERM ? EXIT_SUCCESS : EXIT_FAILURE;
}
