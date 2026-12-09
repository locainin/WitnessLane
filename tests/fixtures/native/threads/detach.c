// Checks detached registry cleanup before and after a worker finishes
// A synthetic detach error keeps a joinable worker in the registry

#include "locks.c"
#include "lock-threads.c"
#include <sched.h>
#include <semaphore.h>

static sem_t ready;
static sem_t proceed;
static int reject_detach;
int __real_pthread_detach(pthread_t);

int __wrap_pthread_detach(pthread_t thread) {
    return reject_detach ? EAGAIN : __real_pthread_detach(thread);
}

static void check(int condition) {
    if (!condition) abort();
}

static void *work(void *argument) {
    check(sem_post(&ready) == 0);
    if (argument != NULL) check(sem_wait(&proceed) == 0);
    return NULL;
}

static int registry_finished(void) {
    witness_locks_registry_lock();
    int finished = threads != NULL && threads->finished;
    witness_locks_registry_unlock();
    return finished;
}

static int registry_empty(void) {
    witness_locks_registry_lock();
    int empty = threads == NULL;
    witness_locks_registry_unlock();
    return empty;
}

static void wait_until(int (*predicate)(void)) {
    for (int attempt = 0; attempt < 1000000 && !predicate(); ++attempt) sched_yield();
    check(predicate());
}

int main(void) {
    check(sem_init(&ready, 0, 0) == 0 && sem_init(&proceed, 0, 0) == 0);
    pthread_t child;

    // Detach while the worker is still inside its callback
    check(witness_thread_create(&child, NULL, work, &child, "running") == 0);
    check(sem_wait(&ready) == 0 && witness_thread_detach(child, "detach-running") == 0);
    check(sem_post(&proceed) == 0);
    wait_until(registry_empty);

    // A completed joinable worker is retired by a later successful detach
    check(witness_thread_create(&child, NULL, work, NULL, "finished") == 0);
    check(sem_wait(&ready) == 0);
    wait_until(registry_finished);
    check(witness_thread_detach(child, "detach-finished") == 0 && registry_empty());

    // A failed detach leaves the worker available for an ordinary join
    check(witness_thread_create(&child, NULL, work, &child, "joinable") == 0);
    check(sem_wait(&ready) == 0);
    reject_detach = 1;
    check(witness_thread_detach(child, "detach-failed") == EAGAIN && !registry_empty());
    reject_detach = 0;
    check(sem_post(&proceed) == 0 && witness_thread_join(child, NULL, "join") == 0 && registry_empty());
    check(sem_destroy(&ready) == 0 && sem_destroy(&proceed) == 0);
    return EXIT_SUCCESS;
}
