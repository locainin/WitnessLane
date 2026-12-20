// Starts C and Rust writes together on partially overlapping storage
// The wide C write covers the upper half written by Rust

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 128 };

union shared_word {
    uint32_t wide;
    uint16_t halves[2];
};

static pthread_barrier_t start;
static union shared_word word;

extern void lb_partial_race(unsigned char *storage);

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

    // INTENTIONAL UB: the upper two bytes overlap the C writer
    lb_partial_race((unsigned char *)&word);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&start, NULL, 2));
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    wait_for_start();

    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        // INTENTIONAL UB: volatile retains the write without ordering it
        volatile uint32_t *wide = &word.wide;
        *wide = round;
    }

    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&start));
    printf("observed=%u\n", word.wide);
    return EXIT_SUCCESS;
}

// Rust code
/*
const WRITE_ROUNDS: u16 = 128;

/// Writes the upper half of a shared word
///
/// # Safety
/// `storage` must address an aligned four-byte word that remains live
/// This fixture deliberately violates exclusive access to that word
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_partial_race(storage: *mut u8) {
    // SAFETY: the host supplies a four-byte union aligned for both widths
    let half = unsafe { storage.add(2).cast::<u16>() };
    for round in 0..WRITE_ROUNDS {
        // INTENTIONAL UB: the C writer can access these two bytes concurrently
        unsafe { half.write_volatile(round) };
    }
}
*/
