// Redundant evaluators approach opposite ends and commit only the first result per block

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

extern void escape_length(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {125, 126, 1, 2, 0, 9, 4, 250},
    {1, 2, 3, 4, 5, 6, 7, 8},
    {126, 126, 125, 125, 126, 125, 125, 126},
    {1, 0, 126, 0, 4, 7, 6, 1},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {10, 8, 16, 9};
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
        escape_length(blocks[index], &result);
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
/// Count bytes after escaping every frame delimiter and escape byte
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn escape_length(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let length = x
        .iter()
        .map(|&byte| match byte {
            125 | 126 => 2,
            _ => 1,
        })
        .sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(length) };
}
*/
