//! Rust waits for the C try-lock and handoff phases to finish before starting the three workers

use std::thread;

unsafe extern "C" {
    fn complete_decoys();
    fn lb_decoy_three_way_deadlock_init() -> i32;
    fn alpha_to_beta();
    fn beta_to_gamma();
    fn gamma_to_alpha();
    fn finish_cycle();
}

fn main() {
    // SAFETY: the preliminary workers join before the next phase starts
    unsafe { complete_decoys() };
    // SAFETY: initialize the C barrier once for the three distinct participants
    assert_eq!(unsafe { lb_decoy_three_way_deadlock_init() }, 0);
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
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

// The three decoy locks have separate lifetimes from the final cycle locks
static pthread_mutex_t decoy_a = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t decoy_b = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t decoy_c = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t decoy_ready;
static pthread_barrier_t decoy_attempted;
static pthread_barrier_t cycle_ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(pthread_barrier_t *barrier) {
    int status = pthread_barrier_wait(barrier);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *decoy_owner(void *unused) {
    (void)unused;
    // Keep decoy_a held while the other worker attempts its trylock
    require_success(pthread_mutex_lock(&decoy_a));
    require_success(pthread_mutex_lock(&decoy_b));
    require_success(pthread_mutex_trylock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_b));
    rendezvous(&decoy_ready);
    rendezvous(&decoy_attempted);
    require_success(pthread_mutex_unlock(&decoy_a));
    return NULL;
}

static void *decoy_follower(void *unused) {
    (void)unused;
    // The first barrier makes this failed trylock deterministic
    rendezvous(&decoy_ready);
    if (pthread_mutex_trylock(&decoy_a) != EBUSY) abort();
    require_success(pthread_mutex_lock(&decoy_b));
    require_success(pthread_mutex_trylock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_b));
    rendezvous(&decoy_attempted);

    // Decoy_a passes from the first worker to this worker
    require_success(pthread_mutex_lock(&decoy_a));
    require_success(pthread_mutex_trylock(&decoy_b));
    require_success(pthread_mutex_unlock(&decoy_b));
    require_success(pthread_mutex_unlock(&decoy_a));
    return NULL;
}

void complete_decoys(void) {
    pthread_t owner;
    pthread_t follower;
    require_success(pthread_barrier_init(&decoy_ready, NULL, 2));
    require_success(pthread_barrier_init(&decoy_attempted, NULL, 2));
    require_success(pthread_create(&owner, NULL, decoy_owner, NULL));
    require_success(pthread_create(&follower, NULL, decoy_follower, NULL));
    require_success(pthread_join(owner, NULL));
    require_success(pthread_join(follower, NULL));
    require_success(pthread_barrier_destroy(&decoy_ready));
    require_success(pthread_barrier_destroy(&decoy_attempted));

    // Fresh lifetimes reuse the storage in the opposite acquisition order
    require_success(pthread_mutex_destroy(&decoy_a));
    require_success(pthread_mutex_destroy(&decoy_b));
    require_success(pthread_mutex_destroy(&decoy_c));
    require_success(pthread_mutex_init(&decoy_a, NULL));
    require_success(pthread_mutex_init(&decoy_b, NULL));
    require_success(pthread_mutex_init(&decoy_c, NULL));
    require_success(pthread_mutex_lock(&decoy_c));
    require_success(pthread_mutex_lock(&decoy_b));
    require_success(pthread_mutex_trylock(&decoy_a));
    require_success(pthread_mutex_unlock(&decoy_a));
    require_success(pthread_mutex_unlock(&decoy_b));
    require_success(pthread_mutex_unlock(&decoy_c));
    require_success(pthread_mutex_destroy(&decoy_a));
    require_success(pthread_mutex_destroy(&decoy_b));
    require_success(pthread_mutex_destroy(&decoy_c));
}

void alpha_to_beta(void) {
    // This request waits for beta while alpha remains owned
    require_success(pthread_mutex_lock(&alpha));
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
}

void beta_to_gamma(void) {
    // This request waits for gamma while beta remains owned
    require_success(pthread_mutex_lock(&beta));
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&beta));
}

void gamma_to_alpha(void) {
    // This request waits for alpha while gamma remains owned
    require_success(pthread_mutex_lock(&gamma));
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&gamma));
}

int lb_decoy_three_way_deadlock_init(void) {
    return pthread_barrier_init(&cycle_ready, NULL, 3);
}

void finish_cycle(void) {
    require_success(pthread_barrier_destroy(&cycle_ready));
    require_success(pthread_mutex_destroy(&alpha));
    require_success(pthread_mutex_destroy(&beta));
    require_success(pthread_mutex_destroy(&gamma));
}
*/
