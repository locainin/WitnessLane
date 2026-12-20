// Runs overlapping C and Rust writes on one C static scalar
// Uses a barrier only before the conflicting accesses begin
// Expects evidence from the separate ThreadSanitizer execution

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 256 };

static pthread_barrier_t start;
static uint32_t shared_counter;

extern void lb_race_write(uint32_t *value);

static void require_success(int status) {
    if (status != 0) abort();
}

static void wait_for_start(void) {
    const int status = pthread_barrier_wait(&start);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void *rust_writer(void *unused) {
    (void)unused;
    wait_for_start();

    // INTENTIONAL UB: main writes the same non-atomic scalar concurrently
    lb_race_write(&shared_counter);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&start, NULL, 2));
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    wait_for_start();

    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        // INTENTIONAL UB: volatile preserves access but provides no synchronization
        volatile uint32_t *slot = &shared_counter;
        *slot = *slot + 1U;
    }

    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&start));
    printf("observed=%u\n", shared_counter);
    return EXIT_SUCCESS;
}

// Rust code
/*
const WRITE_ROUNDS: u32 = 256;

/// Performs the Rust half of an intentionally racy update
///
/// # Safety
/// `value` must be live and aligned, but this fixture violates exclusive access
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_race_write(value: *mut u32) {
    if value.is_null() {
        return;
    }

    for _ in 0..WRITE_ROUNDS {
        // INTENTIONAL UB: the C thread accesses the same scalar concurrently
        let current = unsafe { value.read_volatile() };
        unsafe { value.write_volatile(current.wrapping_add(1)) };
    }
}
*/
