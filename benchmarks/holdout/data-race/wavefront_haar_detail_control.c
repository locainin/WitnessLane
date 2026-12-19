// Concurrent paths across a two by two tile meet at the maximum-weight terminal cell

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void haar_detail(const int32_t *input, int32_t *out);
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
    const int32_t expected[4] = {58, 122, 90, 639};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static void *extend(void *arg) {
    int cell = *(int *)arg;
    haar_detail(blocks[cell], &actual[cell]);
    // Both paths share the initial weight and own different intermediate cells
    actual[cell] += actual[0];
    return NULL;
}

int main(void) {
    haar_detail(blocks[0], &actual[0]);
    int east = 1, south = 2;
    pthread_t path;
    check(pthread_create(&path, NULL, extend, &east));
    extend(&south);
    check(pthread_join(path, NULL));
    haar_detail(blocks[3], &actual[3]);
    actual[3] += actual[1] > actual[2] ? actual[1] : actual[2];
    verify();
}

// Rust code
/*
/// Sum squared differences of adjacent pairs for unscaled Haar detail energy
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn haar_detail(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let detail = x
        .chunks_exact(2)
        .map(|pair| (pair[0] - pair[1]).pow(2))
        .sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(detail) };
}
*/
