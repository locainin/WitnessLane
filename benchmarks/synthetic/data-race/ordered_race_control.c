// Uses the same cross-language writes as the race case
// Joins the Rust writer before the C host touches the scalar
// Provides a ThreadSanitizer no-report control with real shared storage

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 256 };

static uint32_t shared_counter;

extern void lb_ordered_write(uint32_t *value);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *rust_writer(void *unused) {
    (void)unused;

    // The later join orders every foreign write before the C phase
    lb_ordered_write(&shared_counter);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    require_success(pthread_join(worker, NULL));

    // This phase starts only after the foreign writer has terminated
    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        volatile uint32_t *slot = &shared_counter;
        *slot = *slot + 1U;
    }

    printf("ordered=%u\n", shared_counter);
    return shared_counter == 2U * WRITE_ROUNDS ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
const WRITE_ROUNDS: u32 = 256;

/// Performs the first half of a join-ordered update
///
/// # Safety
/// `value` must be live, aligned, writable, and free of concurrent access
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_ordered_write(value: *mut u32) {
    if value.is_null() {
        return;
    }

    for _ in 0..WRITE_ROUNDS {
        // SAFETY: the C host waits in pthread_join throughout this phase
        let current = unsafe { value.read_volatile() };
        unsafe { value.write_volatile(current.wrapping_add(1)) };
    }
}
*/
