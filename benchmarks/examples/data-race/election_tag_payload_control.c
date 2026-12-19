// Redundant evaluators approach opposite ends and commit only the first result per block

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

extern void tag_payload(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {3, 8, 2, 6, 1, 4, 3, 6},
    {0, 5, 1, 4, 2, 5, 4, 9},
    {3, 4, 3, 1, 3, 2, 3, 3},
    {4, 5, 2, 4, 3, 3, 1, 9},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {14, 0, 10, 3};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static atomic_bool claimed[4];
static void *evaluate(void *order) {
    bool reverse = *(bool *)order;
    for (int i = 0; i < 4; ++i) {
        int index = reverse ? 3 - i : i;
        int32_t result;
        tag_payload(blocks[index], &result);
        // The flag elects a single writer, while the final join publishes its value
        if (!atomic_exchange_explicit(&claimed[index], true, memory_order_relaxed)) {
            actual[index] = result;
        }
    }
    return NULL;
}

int main(void) {
    pthread_t worker;
    bool forward = false, reverse = true;
    check(pthread_create(&worker, NULL, evaluate, &reverse));
    evaluate(&forward);
    check(pthread_join(worker, NULL));
    verify();
}

// Rust code
/*
/// Sum payload bytes for tag 3 in a sequence of tag and length pairs
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tag_payload(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let bytes = x
        .chunks_exact(2)
        .filter(|pair| pair[0] == 3)
        .map(|pair| pair[1])
        .sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(bytes) };
}
*/
