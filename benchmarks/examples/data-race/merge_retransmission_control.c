// Two shards rank local results before the parent merges their ordered runs

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void retransmission(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {6, 2, 3, 6, 9, 2, 1, 3},
    {1, 2, 3, 4, 5, 6, 7, 8},
    {7, 7, 8, 9, 1, 2, 3, 6},
    {9, 4, 2, 5, 1, 8, 7, 4},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {0, 2, 4, 8};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static int32_t runs[2][2];
static void *rank_pair(void *part) {
    int side = *(int *)part;
    int32_t *pair = runs[side];
    retransmission(blocks[2 * side], &pair[0]);
    retransmission(blocks[2 * side + 1], &pair[1]);
    if (pair[0] > pair[1]) {
        int32_t tmp = pair[0];
        pair[0] = pair[1];
        pair[1] = tmp;
    }
    return NULL;
}

int main(void) {
    pthread_t worker;
    int left = 0, right = 1;
    check(pthread_create(&worker, NULL, rank_pair, &left));
    rank_pair(&right);
    check(pthread_join(worker, NULL));
    // The join makes both runs immutable for the duration of the merge
    int a = 0, b = 0;
    for (int i = 0; i < 4; ++i) {
        if (b == 2 || (a < 2 && runs[0][a] <= runs[1][b]))
            actual[i] = runs[0][a++];
        else
            actual[i] = runs[1][b++];
    }
    verify();
}

// Rust code
/*
/// Locate the first repeated packet ID using a one-based position or zero if absent
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn retransmission(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let duplicate = (1..8)
        .find(|&i| x[..i].contains(&x[i]))
        .map_or(0, |i| i as i32 + 1);
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(duplicate) };
}
*/
