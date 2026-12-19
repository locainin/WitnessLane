// The parent sizes the merged frame from the other shard before joining its worker

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <string.h>
#include <stdint.h>
#include <stdlib.h>

extern void escape_length(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {125, 126, 1, 2, 0, 9, 4, 250},
    {1, 2, 3, 4, 5, 6, 7, 8},
    {126, 126, 125, 125, 126, 125, 125, 126},
    {1, 0, 126, 0, 4, 7, 6, 1},
};

static void check(int status) {
    if (status) abort();
}

static int32_t left[2];

static void *measure_left(void *unused) {
    (void)unused;
    escape_length(blocks[0], &left[0]);
    escape_length(blocks[1], &left[1]);
    return NULL;
}

int main(void) {
    int32_t right[2];
    pthread_t worker;
    check(pthread_create(&worker, NULL, measure_left, NULL));
    escape_length(blocks[2], &right[0]);
    escape_length(blocks[3], &right[1]);
    // INTENTIONAL UB: the bulk copy can overlap the writes to the left shard
    int32_t snapshot[2];
    memcpy(snapshot, left, sizeof snapshot);
    check(pthread_join(worker, NULL));
    volatile int64_t total = (int64_t)snapshot[0] + snapshot[1] + right[0] + right[1];
    (void)total;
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
    // The caller must synchronize access to the output slot
    unsafe { out.write(length) };
}
*/
