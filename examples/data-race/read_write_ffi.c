// Starts a C reader and a Rust writer on the same scalar
// The start barrier does not order their later accesses

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { ACCESS_ROUNDS = 128 };

static pthread_barrier_t start;
static uint32_t shared_value;

extern void lb_read_race(uint32_t *value);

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

    // INTENTIONAL UB: the C thread reads this value concurrently
    lb_read_race(&shared_value);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&start, NULL, 2));
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    wait_for_start();

    uint32_t total = 0;
    for (uint32_t round = 0; round < ACCESS_ROUNDS; ++round) {
        // INTENTIONAL UB: volatile does not order this read with the writer
        const volatile uint32_t *value = &shared_value;
        total += *value;
    }

    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&start));
    printf("observed=%u\n", total);
    return EXIT_SUCCESS;
}

// Rust code
/*
const ACCESS_ROUNDS: u32 = 128;

/// Writes the scalar read by the C host
///
/// # Safety
/// `value` must be live, aligned, and writable
/// This fixture deliberately violates exclusive access to the scalar
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_read_race(value: *mut u32) {
    for round in 0..ACCESS_ROUNDS {
        // INTENTIONAL UB: the C reader can access the scalar concurrently
        unsafe { value.write_volatile(round) };
    }
}
*/
