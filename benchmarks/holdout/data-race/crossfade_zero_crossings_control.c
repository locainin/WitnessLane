// Workers publish block measurements at a barrier before blending across the seam

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void zero_crossings(const int32_t *input, int32_t *out);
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
    const int32_t expected[4] = {2, 2, 3, 5};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_barrier_t phase;
static int32_t samples[4];

static void *blend(void *arg) {
    int start = *(int *)arg;
    for (int i = start; i < start + 2; ++i) zero_crossings(blocks[i], &samples[i]);
    int status = pthread_barrier_wait(&phase);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    // Both halves are frozen now, including the wrap from block three to zero
    for (int i = start; i < start + 2; ++i) {
        actual[i] = (3 * samples[i] + samples[(i + 1) % 4]) / 4;
    }
    return NULL;
}

int main(void) {
    check(pthread_barrier_init(&phase, NULL, 2));
    pthread_t worker;
    int left = 0, right = 2;
    check(pthread_create(&worker, NULL, blend, &left));
    blend(&right);
    check(pthread_join(worker, NULL));
    check(pthread_barrier_destroy(&phase));
    verify();
}

// Rust code
/*
/// Count changes of sign across nonzero samples, ignoring silent gaps
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zero_crossings(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut previous = 0;
    let mut crossings = 0;
    for &sample in x {
        if sample == 0 {
            continue;
        }
        if sample * previous < 0 {
            crossings += 1;
        }
        previous = sample;
    }
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(crossings) };
}
*/
