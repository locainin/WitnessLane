//! Rust starts three C workers that each keep one mutex while requesting the next

use std::thread;

unsafe extern "C" {
    fn lb_three_way_deadlock_init() -> i32;
    fn alpha_to_beta();
    fn beta_to_gamma();
    fn gamma_to_alpha();
    fn finish_cycle();
}

fn main() {
    // SAFETY: initialize the C barrier once for the three distinct participants
    assert_eq!(unsafe { lb_three_way_deadlock_init() }, 0);
    thread::scope(|scope| {
        // SAFETY: all C locks remain live through the last possible join
        let alpha = scope.spawn(|| unsafe { alpha_to_beta() });
        let beta = scope.spawn(|| unsafe { beta_to_gamma() });
        let gamma = scope.spawn(|| unsafe { gamma_to_alpha() });
        alpha.join().expect("alpha worker failed");
        beta.join().expect("beta worker failed");
        gamma.join().expect("gamma worker failed");
    });

    // SAFETY: only reachable if every worker released its locks and returned
    unsafe { finish_cycle() };
    panic!("the cycle completed unexpectedly");
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>

// Static initialization gives every lock a closed compiler-proved lifetime
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t first_locks_held;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    // Every first lock must be owned before a second request can run
    int status = pthread_barrier_wait(&first_locks_held);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

void alpha_to_beta(void) {
    // Retaining alpha while requesting beta creates the first edge
    require_success(pthread_mutex_lock(&alpha));
    rendezvous();
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
}

void beta_to_gamma(void) {
    // Retaining beta while requesting gamma creates the second edge
    require_success(pthread_mutex_lock(&beta));
    rendezvous();
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&beta));
}

void gamma_to_alpha(void) {
    // Retaining gamma while requesting alpha closes the cycle
    require_success(pthread_mutex_lock(&gamma));
    rendezvous();
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&gamma));
}

int lb_three_way_deadlock_init(void) {
    return pthread_barrier_init(&first_locks_held, NULL, 3);
}

void finish_cycle(void) {
    require_success(pthread_barrier_destroy(&first_locks_held));
    require_success(pthread_mutex_destroy(&alpha));
    require_success(pthread_mutex_destroy(&beta));
    require_success(pthread_mutex_destroy(&gamma));
}
*/
