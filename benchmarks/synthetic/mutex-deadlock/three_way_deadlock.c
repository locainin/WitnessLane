// Forms a current three-thread cycle across three private C static mutexes
// Calls Rust after each first acquisition without exposing a mutex pointer
// Requires a frozen three-edge wait witness rather than the timeout alone

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

// Static initializers keep every lock site closed and compiler-provable
static pthread_mutex_t alpha = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t beta = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t gamma = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t first_locks_held;

extern uint32_t lb_cycle_noise(uint32_t member);

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    // No second request can begin until all three first locks are owned
    const int status = pthread_barrier_wait(&first_locks_held);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *alpha_to_beta(void *unused) {
    (void)unused;
    // This edge waits for beta while retaining alpha
    require_success(pthread_mutex_lock(&alpha));
    rendezvous();
    if (lb_cycle_noise(1) != 0x9e37U) abort();
    require_success(pthread_mutex_lock(&beta));
    require_success(pthread_mutex_unlock(&beta));
    require_success(pthread_mutex_unlock(&alpha));
    return NULL;
}

static void *beta_to_gamma(void *unused) {
    (void)unused;
    // This edge waits for gamma while retaining beta
    require_success(pthread_mutex_lock(&beta));
    rendezvous();
    if (lb_cycle_noise(2) != 0x13c6eU) abort();
    require_success(pthread_mutex_lock(&gamma));
    require_success(pthread_mutex_unlock(&gamma));
    require_success(pthread_mutex_unlock(&beta));
    return NULL;
}

static void *gamma_to_alpha(void *unused) {
    (void)unused;
    // This edge closes the cycle by waiting for retained alpha
    require_success(pthread_mutex_lock(&gamma));
    rendezvous();
    if (lb_cycle_noise(3) != 0x1daa5U) abort();
    require_success(pthread_mutex_lock(&alpha));
    require_success(pthread_mutex_unlock(&alpha));
    require_success(pthread_mutex_unlock(&gamma));
    return NULL;
}

int main(void) {
    pthread_t workers[3];

    // Exactly three participants make the barrier release deterministic
    require_success(pthread_barrier_init(&first_locks_held, NULL, 3));
    require_success(pthread_create(&workers[0], NULL, alpha_to_beta, NULL));
    require_success(pthread_create(&workers[1], NULL, beta_to_gamma, NULL));
    require_success(pthread_create(&workers[2], NULL, gamma_to_alpha, NULL));

    // Every join remains unfinished after the three wait requests form a cycle
    for (size_t index = 0; index < 3; ++index) require_success(pthread_join(workers[index], NULL));
    require_success(pthread_barrier_destroy(&first_locks_held));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Produces per-member work without receiving any mutex address
#[unsafe(no_mangle)]
pub extern "C" fn lb_cycle_noise(member: u32) -> u32 {
    member.wrapping_mul(0x9e37)
}
*/
