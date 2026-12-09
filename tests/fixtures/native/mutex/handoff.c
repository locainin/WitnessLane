// Exercises a delayed mutex unlock return against a successful successor
// Keeps the original lock operations under the normal pthread interface
// Writes the real native journal to the descriptor supplied by the test

#define _POSIX_C_SOURCE 200809L
#include "locks.h"

#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static pthread_mutex_t gate;
static pthread_mutex_t idle;
static _Atomic int phase;
static _Atomic int armed = 1;
static int value;

int __real_pthread_mutex_unlock(pthread_mutex_t *mutex);

int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    int result = __real_pthread_mutex_unlock(mutex);
    if (mutex == &gate && result == 0 && atomic_exchange_explicit(&armed, 0, memory_order_relaxed) == 1) {
        atomic_store_explicit(&phase, 1, memory_order_release);
        while (atomic_load_explicit(&phase, memory_order_acquire) != 2) sched_yield();
    }
    return result;
}

static void *first(void *unused) {
    (void)unused;
    if (witness_mutex_lock(&gate, "lock-first") != 0) abort();
    value++;
    if (witness_mutex_unlock(&gate, "unlock-first") != 0) abort();
    return NULL;
}

static void *second(void *unused) {
    (void)unused;
    while (atomic_load_explicit(&phase, memory_order_acquire) != 1) sched_yield();
    if (witness_mutex_lock(&gate, "lock-second") != 0) abort();
    value++;
    atomic_store_explicit(&phase, 2, memory_order_release);
    if (witness_mutex_unlock(&gate, "unlock-second") != 0) abort();
    return NULL;
}

static int attr_case(const char *name) {
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0) return EXIT_FAILURE;
    if (strcmp(name, "recursive") == 0 && pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE) != 0) return EXIT_FAILURE;
    if (strcmp(name, "shared") == 0 && pthread_mutexattr_setpshared(&attr, PTHREAD_PROCESS_SHARED) != 0) return EXIT_FAILURE;
    if (strcmp(name, "robust") == 0 && pthread_mutexattr_setrobust(&attr, PTHREAD_MUTEX_ROBUST) != 0) return EXIT_FAILURE;
    if (strcmp(name, "normal") == 0 && pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_NORMAL) != 0) return EXIT_FAILURE;
    atomic_store_explicit(&armed, 0, memory_order_relaxed);
    if (witness_mutex_init(&gate, &attr, "init") != 0) return EXIT_FAILURE;
    if (witness_mutex_lock(&gate, "lock") != 0) return EXIT_FAILURE;
    if (witness_mutex_unlock(&gate, "unlock") != 0) return EXIT_FAILURE;
    if (witness_mutex_destroy(&gate, "destroy") != 0) return EXIT_FAILURE;
    return pthread_mutexattr_destroy(&attr) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}

static int unrelated_recursive(void) {
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0 || pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE) != 0) return EXIT_FAILURE;
    if (witness_mutex_init(&idle, &attr, "recursive-init") != 0 || pthread_mutexattr_destroy(&attr) != 0) return EXIT_FAILURE;
    if (witness_mutex_lock(&idle, "recursive-lock") != 0 || witness_mutex_lock(&idle, "recursive-relock") != 0) return EXIT_FAILURE;
    if (witness_mutex_unlock(&idle, "recursive-unlock") != 0 || witness_mutex_unlock(&idle, "recursive-unlock") != 0) return EXIT_FAILURE;
    return witness_mutex_destroy(&idle, "recursive-destroy") == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}

int main(int argc, char **argv) {
    int idle_case = argc == 2 && strcmp(argv[1], "idle") == 0;
    int recursive_case = argc == 2 && strcmp(argv[1], "unrelated-recursive") == 0;
    if (argc == 2 && !idle_case && !recursive_case) return attr_case(argv[1]);
    pthread_t one;
    pthread_t two;
    if (witness_mutex_init(&gate, NULL, "init") != 0) return EXIT_FAILURE;
    if (idle_case && witness_mutex_init(&idle, NULL, "idle-init") != 0) return EXIT_FAILURE;
    if (idle_case && witness_mutex_destroy(&idle, "idle-destroy") != 0) return EXIT_FAILURE;
    if (recursive_case && unrelated_recursive() != EXIT_SUCCESS) return EXIT_FAILURE;
    if (witness_thread_create(&one, NULL, first, NULL, "create-first") != 0) return EXIT_FAILURE;
    if (witness_thread_create(&two, NULL, second, NULL, "create-second") != 0) return EXIT_FAILURE;
    if (witness_thread_join(one, NULL, "join-first") != 0) return EXIT_FAILURE;
    if (witness_thread_join(two, NULL, "join-second") != 0) return EXIT_FAILURE;
    if (witness_mutex_destroy(&gate, "destroy") != 0) return EXIT_FAILURE;
    printf("%d\n", value);
    return value == 2 ? EXIT_SUCCESS : EXIT_FAILURE;
}
