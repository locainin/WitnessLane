// Isolates one recorder synchronization path between unrelated workers
#define _GNU_SOURCE
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int monitored_lock(pthread_mutex_t *mutex);
static int monitored_unlock(pthread_mutex_t *mutex);
static int monitored_create(pthread_t *thread, const pthread_attr_t *attr,
                            void *(*start)(void *), void *argument);
static int monitored_join(pthread_t thread, void **result);
#define pthread_mutex_lock monitored_lock
#define pthread_mutex_unlock monitored_unlock
#define pthread_create monitored_create
#define pthread_join monitored_join
#undef _XOPEN_SOURCE
#include "../../../../native/generic/locks.c"
#include "../../../../native/generic/lock-threads.c"
#undef pthread_mutex_lock
#undef pthread_mutex_unlock
#undef pthread_create
#undef pthread_join

enum phase { BEFORE_CALLBACK, IN_CALLBACK, AFTER_CALLBACK };
static _Thread_local enum phase phase;
static _Thread_local int role;
static pthread_barrier_t start_gate;
static _Atomic int first_done;
static _Atomic int second_done;
static _Atomic int first_started;
static _Atomic int first_joining;
static pthread_mutex_t *first_locks[16];
static pthread_mutex_t *second_locks[16];
static size_t first_count;
static size_t second_count;
static int completed[2];
static int test_safe;
static int test_early;
static int test_late;
static int shared_value;
static _Atomic int observed;
static pthread_mutex_t application_mutex = PTHREAD_MUTEX_INITIALIZER;

static int monitored_lock(pthread_mutex_t *mutex) {
    int result = pthread_mutex_lock(mutex);
    if (result == 0 && role == 1 && phase == AFTER_CALLBACK && first_count < 16) {
        first_locks[first_count++] = mutex;
    }
    if (result == 0 && role == 2 && phase == BEFORE_CALLBACK && second_count < 16) {
        second_locks[second_count++] = mutex;
    }
    return result;
}

static int monitored_unlock(pthread_mutex_t *mutex) {
    return pthread_mutex_unlock(mutex);
}

static void *callback(void *argument) {
    int index = *(int *)argument;
    phase = IN_CALLBACK;
    if (test_early && index == 0) atomic_store_explicit(&first_started, 1, memory_order_relaxed);
    if (test_safe) {
        if (pthread_mutex_lock(&application_mutex) != 0) abort();
        if (index == 0) shared_value = 1;
        else atomic_store_explicit(&observed, shared_value, memory_order_relaxed);
        if (pthread_mutex_unlock(&application_mutex) != 0) abort();
    }
    completed[index] = 1;
    phase = AFTER_CALLBACK;
    return NULL;
}

struct runner {
    void *(*start)(void *);
    void *argument;
    int index;
};
static struct runner runners[2];
static int created;

static void *run_worker(void *argument) {
    struct runner *runner = argument;
    role = runner->index + 1;
    if (test_late && runner->index == 0) {
        while (!atomic_load_explicit(&first_joining, memory_order_relaxed)) sched_yield();
    }
    if (!test_early) {
        int barrier = pthread_barrier_wait(&start_gate);
        if (barrier != 0 && barrier != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    }
    if (runner->index == 1) {
        // This relaxed flag controls the test schedule without ordering the callbacks
        while (!atomic_load_explicit(&first_done, memory_order_relaxed)) sched_yield();
    }
    void *result = runner->start(runner->argument);
    if (runner->index == 0) {
        atomic_store_explicit(&first_done, 1, memory_order_relaxed);
        while (!atomic_load_explicit(&second_done, memory_order_relaxed)) sched_yield();
    } else atomic_store_explicit(&second_done, 1, memory_order_relaxed);
    return result;
}

static int monitored_create(pthread_t *thread, const pthread_attr_t *attr,
                            void *(*start)(void *), void *argument) {
    if (created >= 2) abort();
    struct runner *runner = &runners[created];
    runner->start = start;
    runner->argument = argument;
    runner->index = created++;
    int status = pthread_create(thread, attr, run_worker, runner);
    if (status == 0 && test_early && runner->index == 0) {
        while (!atomic_load_explicit(&first_started, memory_order_relaxed)) sched_yield();
    }
    return status;
}

static int monitored_join(pthread_t thread, void **result) {
    if (test_late) atomic_store_explicit(&first_joining, 1, memory_order_relaxed);
    return pthread_join(thread, result);
}

int main(int argc, char **argv) {
    if (argc > 2) return 5;
    if (argc == 2) {
        test_safe = strstr(argv[1], "safe") != NULL;
        test_early = strstr(argv[1], "early") != NULL;
        test_late = strstr(argv[1], "late") != NULL;
    }
    int indexes[] = {0, 1};
    pthread_t threads[2];
    if (pthread_barrier_init(&start_gate, NULL, 2) != 0) return 1;
    for (int index = 0; index < 2; ++index) {
        int status = witness_thread_create(&threads[index], NULL, callback, &indexes[index],
            index == 0 ? "first" : "second");
        if (status != 0) return 2;
    }
    for (int index = 0; index < 2; ++index) {
        int status = witness_thread_join(threads[index], NULL,
            index == 0 ? "join-first" : "join-second");
        if (status != 0) return 3;
    }
    if (pthread_barrier_destroy(&start_gate) != 0 || !completed[0] || !completed[1]) return 4;
    int shared = 0;
    for (size_t first = 0; first < first_count; ++first) {
        for (size_t second = 0; second < second_count; ++second) {
            if (first_locks[first] == second_locks[second]) shared = 1;
        }
    }
    printf("callbacks=2 shared-lifecycle-mutex=%d observed=%d\n", shared,
           atomic_load_explicit(&observed, memory_order_relaxed));
    return 0;
}
