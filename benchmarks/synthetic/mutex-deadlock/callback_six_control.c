// Worker 5 releases its locks before the callback to break the cycle

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

extern void request_next(int worker);
static pthread_barrier_t ready;
static pthread_mutex_t lock_a = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_b = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_c = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_d = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_e = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t lock_f = PTHREAD_MUTEX_INITIALIZER;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

void acquire_a(void) {
    require_success(pthread_mutex_lock(&lock_a));
    require_success(pthread_mutex_unlock(&lock_a));
}

void acquire_b(void) {
    require_success(pthread_mutex_lock(&lock_b));
    require_success(pthread_mutex_unlock(&lock_b));
}

void acquire_c(void) {
    require_success(pthread_mutex_lock(&lock_c));
    require_success(pthread_mutex_unlock(&lock_c));
}

void acquire_d(void) {
    require_success(pthread_mutex_lock(&lock_d));
    require_success(pthread_mutex_unlock(&lock_d));
}

void acquire_e(void) {
    require_success(pthread_mutex_lock(&lock_e));
    require_success(pthread_mutex_unlock(&lock_e));
}

void acquire_f(void) {
    require_success(pthread_mutex_lock(&lock_f));
    require_success(pthread_mutex_unlock(&lock_f));
}

static void *worker_0(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_a));
    rendezvous();
    request_next(0);
    require_success(pthread_mutex_unlock(&lock_a));
    return NULL;
}

static void *worker_1(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_b));
    rendezvous();
    request_next(1);
    require_success(pthread_mutex_unlock(&lock_b));
    return NULL;
}

static void *worker_2(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_c));
    rendezvous();
    request_next(2);
    require_success(pthread_mutex_unlock(&lock_c));
    return NULL;
}

static void *worker_3(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_d));
    rendezvous();
    request_next(3);
    require_success(pthread_mutex_unlock(&lock_d));
    return NULL;
}

static void *worker_4(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_e));
    rendezvous();
    request_next(4);
    require_success(pthread_mutex_unlock(&lock_e));
    return NULL;
}

static void *worker_5(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&lock_f));
    rendezvous();
    require_success(pthread_mutex_unlock(&lock_f));
    request_next(5);
    return NULL;
}

int main(void) {
    pthread_t workers[6];
    require_success(pthread_barrier_init(&ready, NULL, 6));
    require_success(pthread_create(&workers[0], NULL, worker_0, NULL));
    require_success(pthread_create(&workers[1], NULL, worker_1, NULL));
    require_success(pthread_create(&workers[2], NULL, worker_2, NULL));
    require_success(pthread_create(&workers[3], NULL, worker_3, NULL));
    require_success(pthread_create(&workers[4], NULL, worker_4, NULL));
    require_success(pthread_create(&workers[5], NULL, worker_5, NULL));
    for (int i = 0; i < 6; ++i) require_success(pthread_join(workers[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&lock_a));
    require_success(pthread_mutex_destroy(&lock_b));
    require_success(pthread_mutex_destroy(&lock_c));
    require_success(pthread_mutex_destroy(&lock_d));
    require_success(pthread_mutex_destroy(&lock_e));
    require_success(pthread_mutex_destroy(&lock_f));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn acquire_a();
    fn acquire_b();
    fn acquire_c();
    fn acquire_d();
    fn acquire_e();
    fn acquire_f();
}

/// # Safety
/// The C workers keep every mutex live until the final join
#[unsafe(no_mangle)]
pub unsafe extern "C" fn request_next(worker: i32) {
    // SAFETY: each callback uses a static lock initialized before the barrier
    match worker {
        0 => unsafe { acquire_b() },
        1 => unsafe { acquire_c() },
        2 => unsafe { acquire_d() },
        3 => unsafe { acquire_e() },
        4 => unsafe { acquire_f() },
        5 => unsafe { acquire_a() },
        _ => std::process::abort(),
    }
}
*/
