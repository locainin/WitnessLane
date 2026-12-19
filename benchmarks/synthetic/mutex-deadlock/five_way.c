// A five-worker ring requires following four intermediate owners
// Each pthread waits in Rust after acquiring its initial locks

#include <pthread.h>
#include <stdlib.h>

extern void owners_ready(void);

static pthread_mutex_t lock_a = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_b = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_c = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_d = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_e = PTHREAD_MUTEX_INITIALIZER;

static void require_success(int status) {
    if (status != 0) abort();
}

static void *worker_1(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_a));
    owners_ready();
    require_success(pthread_mutex_lock(&lock_b));
    require_success(pthread_mutex_unlock(&lock_b));
    require_success(pthread_mutex_unlock(&lock_a));
    return NULL;
}

static void *worker_2(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_b));
    owners_ready();
    require_success(pthread_mutex_lock(&lock_c));
    require_success(pthread_mutex_unlock(&lock_c));
    require_success(pthread_mutex_unlock(&lock_b));
    return NULL;
}

static void *worker_3(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_c));
    owners_ready();
    require_success(pthread_mutex_lock(&lock_d));
    require_success(pthread_mutex_unlock(&lock_d));
    require_success(pthread_mutex_unlock(&lock_c));
    return NULL;
}

static void *worker_4(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_d));
    owners_ready();
    require_success(pthread_mutex_lock(&lock_e));
    require_success(pthread_mutex_unlock(&lock_e));
    require_success(pthread_mutex_unlock(&lock_d));
    return NULL;
}

static void *worker_5(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_e));
    owners_ready();
    require_success(pthread_mutex_lock(&lock_a));
    require_success(pthread_mutex_unlock(&lock_a));
    require_success(pthread_mutex_unlock(&lock_e));
    return NULL;
}

int main(void) {
    pthread_t workers[5];
    require_success(pthread_create(&workers[0], NULL, worker_1, NULL));
    require_success(pthread_create(&workers[1], NULL, worker_2, NULL));
    require_success(pthread_create(&workers[2], NULL, worker_3, NULL));
    require_success(pthread_create(&workers[3], NULL, worker_4, NULL));
    require_success(pthread_create(&workers[4], NULL, worker_5, NULL));
    for (int i = 0; i < 5; ++i) require_success(pthread_join(workers[i], NULL));
    require_success(pthread_mutex_destroy(&lock_a));
    require_success(pthread_mutex_destroy(&lock_b));
    require_success(pthread_mutex_destroy(&lock_c));
    require_success(pthread_mutex_destroy(&lock_d));
    require_success(pthread_mutex_destroy(&lock_e));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static OWNERS_READY: Barrier = Barrier::new(5);

#[unsafe(no_mangle)]
pub extern "C" fn owners_ready() {
    OWNERS_READY.wait();
}
*/
