// Concurrent paths across a two by two tile meet at the maximum-weight terminal cell

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void energy(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {180, 372, 200, 637};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static void *extend(void *arg) {
    int cell = *(int *)arg;
    energy(blocks[cell], &actual[cell]);
    // Both paths share the initial weight and own different intermediate cells
    actual[cell] += actual[0];
    return NULL;
}

int main(void) {
    energy(blocks[0], &actual[0]);
    int east = 1, south = 2;
    pthread_t path;
    check(pthread_create(&path, NULL, extend, &east));
    extend(&south);
    check(pthread_join(path, NULL));
    energy(blocks[3], &actual[3]);
    actual[3] += actual[1] > actual[2] ? actual[1] : actual[2];
    verify();
}

// Rust code
/*
/// Measure signal energy as the sum of squared amplitudes
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn energy(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let energy = x.iter().map(|&sample| sample * sample).sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(energy) };
}
*/
