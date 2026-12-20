// Starts C and Rust writes to adjacent bytes in the same array
// Each thread owns one byte and neither write overlaps the other

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 128 };

static pthread_barrier_t start;
static uint8_t shared_bytes[2];

extern void lb_disjoint_race(uint8_t *bytes);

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

    // The Rust unit writes only the second byte
    lb_disjoint_race(shared_bytes);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&start, NULL, 2));
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    wait_for_start();

    for (uint8_t round = 0; round < WRITE_ROUNDS; ++round) {
        // The first byte is a separate C memory location
        volatile uint8_t *first = &shared_bytes[0];
        *first = round;
    }

    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&start));
    printf("bytes=%u,%u\n", (unsigned)shared_bytes[0], (unsigned)shared_bytes[1]);
    return shared_bytes[0] == WRITE_ROUNDS - 1 && shared_bytes[1] == WRITE_ROUNDS - 1
        ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
const WRITE_ROUNDS: u8 = 128;

/// Writes the second byte of a shared two-byte array
///
/// # Safety
/// `bytes` must point to a live two-byte array with its second byte writable
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_disjoint_race(bytes: *mut u8) {
    // SAFETY: the host supplies a live two-byte array
    let second = unsafe { bytes.add(1) };
    for round in 0..WRITE_ROUNDS {
        // SAFETY: the host writes only the separate first byte
        unsafe { second.write_volatile(round) };
    }
}
*/
