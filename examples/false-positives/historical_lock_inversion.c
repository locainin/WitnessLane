// Executes both lock orders without overlapping their thread lifetimes
// Calls Rust while each ordered pair is held
// Demonstrates that historical inversion is not a current deadlock

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

// Both workers reuse the same private lock instances in separate lifetimes
static pthread_mutex_t dawn = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t dusk = PTHREAD_MUTEX_INITIALIZER;

extern uint32_t lb_history_noise(uint32_t phase);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *forward_order(void *unused) {
    (void)unused;
    // The first interval records dawn before dusk
    require_success(pthread_mutex_lock(&dawn));
    require_success(pthread_mutex_lock(&dusk));
    if (lb_history_noise(1) != 0x45d9f3bU) abort();
    require_success(pthread_mutex_unlock(&dusk));
    require_success(pthread_mutex_unlock(&dawn));
    return NULL;
}

static void *reverse_order(void *unused) {
    (void)unused;
    // The second interval records dusk before dawn after the first join
    require_success(pthread_mutex_lock(&dusk));
    require_success(pthread_mutex_lock(&dawn));
    if (lb_history_noise(2) != 0x8bb3e76U) abort();
    require_success(pthread_mutex_unlock(&dawn));
    require_success(pthread_mutex_unlock(&dusk));
    return NULL;
}

int main(void) {
    pthread_t worker;

    // Joining here prevents the two ownership intervals from overlapping
    require_success(pthread_create(&worker, NULL, forward_order, NULL));
    require_success(pthread_join(worker, NULL));
    require_success(pthread_create(&worker, NULL, reverse_order, NULL));
    require_success(pthread_join(worker, NULL));

    // Both lock lifetimes close only after every worker has terminated
    require_success(pthread_mutex_destroy(&dusk));
    require_success(pthread_mutex_destroy(&dawn));
    puts("historical inversion completed");
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Produces phase-specific work without receiving either mutex address
#[unsafe(no_mangle)]
pub extern "C" fn lb_history_noise(phase: u32) -> u32 {
    phase.wrapping_mul(0x045d_9f3b)
}
*/
