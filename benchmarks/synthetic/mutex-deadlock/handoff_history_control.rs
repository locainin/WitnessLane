//! Rust waits for the failed try-lock and subsequent handoff before reversing the lock order

use std::thread;

unsafe extern "C" {
    fn prepare_handoff();
    fn first_owner();
    fn follower();
    fn reverse_history();
    fn finish_handoff();
}

fn main() {
    // SAFETY: the owner and follower use the same two initialized barriers
    unsafe { prepare_handoff() };
    let owner = thread::spawn(|| unsafe { first_owner() });
    let next = thread::spawn(|| unsafe { follower() });
    owner.join().expect("owner failed");
    next.join().expect("follower failed");

    // SAFETY: the reversed order runs after both earlier ownership intervals
    unsafe {
        reverse_history();
        finish_handoff();
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

// All three workers reuse these private locks in bounded intervals
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t first_owner_ready;
static pthread_barrier_t follower_attempted;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(pthread_barrier_t *barrier) {
    int status = pthread_barrier_wait(barrier);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

void first_owner(void) {
    // Keep alpha held until the follower has made a nonblocking attempt
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&beta));
    rendezvous(&first_owner_ready);
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
}

void follower(void) {
    // The first owner cannot release alpha before this trylock returns
    rendezvous(&first_owner_ready);
    if (pthread_mutex_trylock(&alpha) != EBUSY) abort();
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&alpha));
}

void reverse_history(void) {
    // The earlier alpha-first intervals have already ended
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&gamma));
}

void prepare_handoff(void) {
    require_success(pthread_barrier_init(&first_owner_ready, NULL, 2));
    require_success(pthread_barrier_init(&follower_attempted, NULL, 2));
}

void finish_handoff(void) {
    require_success(pthread_barrier_destroy(&first_owner_ready));
    require_success(pthread_barrier_destroy(&follower_attempted));
    require_success(pthread_mutex_destroy(&alpha));
    require_success(pthread_mutex_destroy(&beta));
    require_success(pthread_mutex_destroy(&gamma));
}
*/
