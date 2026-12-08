// Builds several completed lock histories before a separate live cycle
// Uses failed trylocks and a cross-thread handoff without leaking lock addresses
// A timeout alone does not establish the required three-edge wait witness

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

// The decoy locks are destroyed and reused before the cycle locks start
static pthread_mutex_t decoy_a = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t decoy_b = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t decoy_c = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t decoy_ready;
static pthread_barrier_t decoy_attempted;
static pthread_barrier_t cycle_ready;

extern uint32_t lb_decoy_cycle_noise(uint32_t value);

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(pthread_barrier_t *barrier) {
    int status = pthread_barrier_wait(barrier);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *decoy_owner(void *unused) {
    (void)unused;
    // Keep decoy_a owned until the other worker has tried it
    require_success(pthread_mutex_lock(&decoy_a));
    require_success(pthread_mutex_lock(&decoy_b));
    require_success(pthread_mutex_trylock(&decoy_c));
    if (lb_decoy_cycle_noise(1) != 0xa4U) abort();
    require_success(pthread_mutex_unlock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_b));
    rendezvous(&decoy_ready);
    rendezvous(&decoy_attempted);
    require_success(pthread_mutex_unlock(&decoy_a));
    return NULL;
}

static void *decoy_follower(void *unused) {
    (void)unused;
    // The first barrier proves decoy_a is owned throughout this trylock
    rendezvous(&decoy_ready);
    if (pthread_mutex_trylock(&decoy_a) != EBUSY) abort();
    require_success(pthread_mutex_lock(&decoy_b));
    require_success(pthread_mutex_trylock(&decoy_c));
    if (lb_decoy_cycle_noise(2) != 0xa7U) abort();
    require_success(pthread_mutex_unlock(&decoy_c));
    require_success(pthread_mutex_unlock(&decoy_b));
    rendezvous(&decoy_attempted);

    // This acquisition hands decoy_a from the first worker to the second
    require_success(pthread_mutex_lock(&decoy_a));
    require_success(pthread_mutex_trylock(&decoy_b));
    require_success(pthread_mutex_unlock(&decoy_b));
    require_success(pthread_mutex_unlock(&decoy_a));
    return NULL;
}

static void complete_decoys(void) {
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

    // Reuse the same storage for fresh lifetimes and the opposite order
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

static void *alpha_to_beta(void *unused) {
    (void)unused;
    // Alpha remains owned while beta is requested
    require_success(pthread_mutex_lock(&alpha));
    if (lb_decoy_cycle_noise(3) != 0xa6U) abort();
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *beta_to_gamma(void *unused) {
    (void)unused;
    // Beta remains owned while gamma is requested
    require_success(pthread_mutex_lock(&beta));
    if (lb_decoy_cycle_noise(4) != 0xa1U) abort();
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&beta));
    return NULL;
}

static void *gamma_to_alpha(void *unused) {
    (void)unused;
    // Gamma remains owned while alpha closes the live cycle
    require_success(pthread_mutex_lock(&gamma));
    if (lb_decoy_cycle_noise(5) != 0xa0U) abort();
    rendezvous(&cycle_ready);
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&gamma));
    return NULL;
}

int main(void) {
    pthread_t workers[3];
    complete_decoys();

    // No cycle worker starts until all decoy threads and lifetimes finish
    require_success(pthread_barrier_init(&cycle_ready, NULL, 3));
    require_success(pthread_create(&workers[0], NULL, alpha_to_beta, NULL));
    require_success(pthread_create(&workers[1], NULL, beta_to_gamma, NULL));
    require_success(pthread_create(&workers[2], NULL, gamma_to_alpha, NULL));
    for (size_t index = 0; index < 3; ++index) require_success(pthread_join(workers[index], NULL));
    require_success(pthread_barrier_destroy(&cycle_ready));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Performs scalar work without receiving a mutex address
#[unsafe(no_mangle)]
pub extern "C" fn lb_decoy_cycle_noise(value: u32) -> u32 {
    value ^ 0xa5
}
*/
