//! Worker 5 releases its locks before the callback to break the cycle

use std::thread;

unsafe extern "C" {
    fn prepare_workers() -> i32;
    fn worker_0();
    fn worker_1();
    fn worker_2();
    fn worker_3();
    fn worker_4();
    fn worker_5();
    fn finish_workers();
    fn acquire_a();
    fn acquire_b();
    fn acquire_c();
    fn acquire_d();
    fn acquire_e();
    fn acquire_f();
}

/// # Safety
/// Each worker calls back with its own index while the C mutexes are live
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

fn main() {
    // SAFETY: initialize the C barrier once before any worker can enter it
    assert_eq!(unsafe { prepare_workers() }, 0);
    thread::scope(|scope| {
        // SAFETY: each role runs once and the full group starts before any join
        let handle_0 = scope.spawn(|| unsafe { worker_0() });
        let handle_1 = scope.spawn(|| unsafe { worker_1() });
        let handle_2 = scope.spawn(|| unsafe { worker_2() });
        let handle_3 = scope.spawn(|| unsafe { worker_3() });
        let handle_4 = scope.spawn(|| unsafe { worker_4() });
        let handle_5 = scope.spawn(|| unsafe { worker_5() });

        handle_0.join().expect("worker 0 failed");
        handle_1.join().expect("worker 1 failed");
        handle_2.join().expect("worker 2 failed");
        handle_3.join().expect("worker 3 failed");
        handle_4.join().expect("worker 4 failed");
        handle_5.join().expect("worker 5 failed");
    });
    // SAFETY: no worker can still be using the barrier or locks
    unsafe { finish_workers() };
}

// C code
/*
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

void worker_0(void) {
    require_success(pthread_mutex_lock(&lock_a));
    rendezvous();
    request_next(0);
    require_success(pthread_mutex_unlock(&lock_a));
}

void worker_1(void) {
    require_success(pthread_mutex_lock(&lock_b));
    rendezvous();
    request_next(1);
    require_success(pthread_mutex_unlock(&lock_b));
}

void worker_2(void) {
    require_success(pthread_mutex_lock(&lock_c));
    rendezvous();
    request_next(2);
    require_success(pthread_mutex_unlock(&lock_c));
}

void worker_3(void) {
    require_success(pthread_mutex_lock(&lock_d));
    rendezvous();
    request_next(3);
    require_success(pthread_mutex_unlock(&lock_d));
}

void worker_4(void) {
    require_success(pthread_mutex_lock(&lock_e));
    rendezvous();
    request_next(4);
    require_success(pthread_mutex_unlock(&lock_e));
}

void worker_5(void) {
    require_success(pthread_mutex_lock(&lock_f));
    rendezvous();
    require_success(pthread_mutex_unlock(&lock_f));
    request_next(5);
}

int prepare_workers(void) {
    return pthread_barrier_init(&ready, NULL, 6);
}

void finish_workers(void) {
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&lock_a));
    require_success(pthread_mutex_destroy(&lock_b));
    require_success(pthread_mutex_destroy(&lock_c));
    require_success(pthread_mutex_destroy(&lock_d));
    require_success(pthread_mutex_destroy(&lock_e));
    require_success(pthread_mutex_destroy(&lock_f));
}
*/
