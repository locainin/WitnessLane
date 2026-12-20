// The two workers partition inputs by parity but update overlapping output bins

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t energy(const int32_t *input, uint32_t *bin);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};

static void check(int status) {
    if (status) abort();
}

static uint32_t bins[4];

static void *scatter(void *arg) {
    for (int i = *(int *)arg; i < 4; i += 2) {
        uint32_t value = energy(blocks[i], &bins[i]);
        // INTENTIONAL UB: the adjacent bin also receives a non-atomic update from Rust
        bins[(i + 1) % 4] += value;
    }
    return NULL;
}

int main(void) {
    int even = 0, odd = 1;
    pthread_t worker;
    check(pthread_create(&worker, NULL, scatter, &even));
    scatter(&odd);
    check(pthread_join(worker, NULL));
}

// Rust code
/*
/// Measure signal energy as the sum of squared amplitudes
///
/// # Safety
/// Supply eight initialized i32 values and an initialized, writable bin
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn energy(input: *const i32, bin: *mut u32) -> u32 {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let value = x.iter().map(|&sample| (sample * sample) as u32).sum();
    // The caller must serialize updates to the bin across both languages
    unsafe { bin.write(bin.read().wrapping_add(value)) };
    value
}
*/
