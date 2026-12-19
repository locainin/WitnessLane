// The east path starts before the parent has initialized the shared origin

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void curvature(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};

static void check(int status) {
    if (status) abort();
}

static int32_t origin;
static int64_t east;

static void *extend_east(void *unused) {
    (void)unused;
    int32_t weight;
    curvature(blocks[1], &weight);
    // INTENTIONAL UB: starting the worker before computing the origin leaves this read unordered
    east = (int64_t)weight + origin;
    return NULL;
}

int main(void) {
    pthread_t path;
    check(pthread_create(&path, NULL, extend_east, NULL));
    curvature(blocks[0], &origin);
    int32_t south, end;
    curvature(blocks[2], &south);
    south += origin;
    check(pthread_join(path, NULL));
    curvature(blocks[3], &end);
    volatile int64_t longest = end + (east > south ? east : south);
    (void)longest;
}

// Rust code
/*
/// Find the strongest absolute response of the three-tap second difference filter
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn curvature(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let peak = x
        .windows(3)
        .map(|w| (w[0] - 2 * w[1] + w[2]).abs())
        .max()
        .unwrap_or(0);
    // The caller must synchronize access to the output slot
    unsafe { out.write(peak) };
}
*/
