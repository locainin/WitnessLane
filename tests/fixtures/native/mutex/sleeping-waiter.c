// The sleeping waiter gives up the first lock before the other two threads form a cycle
#include <pthread.h>
#include <semaphore.h>
#include <stdlib.h>

static pthread_mutex_t first = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t second = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static sem_t ready;

static void check(int result) {
    if (result) abort();
}

static void *waiter(void *unused) {
    (void)unused;
    check(pthread_mutex_lock(&first));
    check(sem_post(&ready));
    for (;;) check(pthread_cond_wait(&changed, &first));
}

static void *worker(void *unused) {
    (void)unused;
    check(pthread_mutex_lock(&second));
    check(sem_post(&ready));
    check(pthread_mutex_lock(&first));
    abort();
}

int main(void) {
    pthread_t sleeper, other;
    check(sem_init(&ready, 0, 0));
    check(pthread_create(&sleeper, NULL, waiter, NULL));
    check(sem_wait(&ready));
    check(pthread_mutex_lock(&first));
    check(pthread_create(&other, NULL, worker, NULL));
    check(sem_wait(&ready));
    check(pthread_mutex_lock(&second));
    abort();
}
