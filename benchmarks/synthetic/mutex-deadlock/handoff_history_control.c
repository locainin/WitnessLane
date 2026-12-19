// Completes a lock handoff before reversing historical acquisition orders
// Uses three private locks and multiple workers without a closed wait cycle
// Calls Rust with scalar values while each acquisition interval is active

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

// These same three lock instances remain private through every worker join
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t first_owner_ready;
static pthread_barrier_t follower_attempted;

extern uint32_t lb_handoff_noise(uint32_t phase);

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(pthread_barrier_t *barrier) {
    int status = pthread_barrier_wait(barrier);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *first_owner(void *unused) {
    (void)unused;
    // Record alpha before beta and keep alpha until the trylock completes
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&beta));
    if (lb_handoff_noise(1) != 0x32U) abort();
    rendezvous(&first_owner_ready);
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *follower(void *unused) {
    (void)unused;
    // Failed trylock does not leave a blocking wait behind
    rendezvous(&first_owner_ready);
    if (pthread_mutex_trylock(&alpha) != EBUSY) abort();
    rendezvous(&follower_attempted);
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_lock(&gamma));
    if (lb_handoff_noise(2) != 0x31U) abort();
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *reverse_history(void *unused) {
    (void)unused;
    // This interval begins after both earlier workers have joined
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_lock(&alpha));
    if (lb_handoff_noise(3) != 0x30U) abort();
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&gamma));
    return NULL;
}

int main(void) {
    pthread_t owner;
    pthread_t next;
    pthread_t reverse;
    require_success(pthread_barrier_init(&first_owner_ready, NULL, 2));
    require_success(pthread_barrier_init(&follower_attempted, NULL, 2));
    require_success(pthread_create(&owner, NULL, first_owner, NULL));
    require_success(pthread_create(&next, NULL, follower, NULL));

    // Both earlier workers finish before the opposite historical order starts
    require_success(pthread_join(owner, NULL));
    require_success(pthread_join(next, NULL));
    require_success(pthread_create(&reverse, NULL, reverse_history, NULL));
    require_success(pthread_join(reverse, NULL));
    require_success(pthread_barrier_destroy(&first_owner_ready));
    require_success(pthread_barrier_destroy(&follower_attempted));
    require_success(pthread_mutex_destroy(&alpha));
    require_success(pthread_mutex_destroy(&beta));
    require_success(pthread_mutex_destroy(&gamma));
    puts("handoff history completed");
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Produces phase-specific work without receiving a lock address
#[unsafe(no_mangle)]
pub extern "C" fn lb_handoff_noise(phase: u32) -> u32 {
    phase ^ 0x33
}
*/
