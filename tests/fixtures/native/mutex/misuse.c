// Exercises rejected operations on a real error-checking mutex
// Keeps the target running after the native API returns errors
// Confirms correct unlock and destruction still complete

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "locks.h"

static pthread_mutex_t lock;
static int worker_result;

static void *worker(void *unused) {
    (void)unused;
    worker_result = witness_mutex_unlock(&lock, "wrong-owner");
    return NULL;
}

int main(int argc, char **argv) {
    pthread_mutexattr_t attr;
    pthread_t thread;
    int safe = argc > 1 && strcmp(argv[1], "safe") == 0;
    if (pthread_mutexattr_init(&attr) != 0 ||
        pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK) != 0 ||
        witness_mutex_init(&lock, &attr, "init") != 0 ||
        pthread_mutexattr_destroy(&attr) != 0 ||
        witness_mutex_lock(&lock, "lock") != 0) return EXIT_FAILURE;
    int self_lock_result = safe ? 0 : witness_mutex_lock(&lock, "self-lock");
    if (!safe && (pthread_create(&thread, NULL, worker, NULL) != 0 ||
                  pthread_join(thread, NULL) != 0)) return EXIT_FAILURE;
    if (witness_mutex_unlock(&lock, "unlock") != 0 || witness_mutex_destroy(&lock, "destroy") != 0) return EXIT_FAILURE;
    printf("self_lock=%d wrong_owner=%d\n", self_lock_result, worker_result);
    return safe ? (self_lock_result == 0 && worker_result == 0 ? EXIT_SUCCESS : EXIT_FAILURE) :
        (self_lock_result == EDEADLK && worker_result == EPERM ? EXIT_SUCCESS : EXIT_FAILURE);
}
