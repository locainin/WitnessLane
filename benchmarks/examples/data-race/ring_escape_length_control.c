// A two-slot FIFO applies backpressure while the receiver drains results in order

#define _XOPEN_SOURCE 700
#include <pthread.h>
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

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int32_t ring[2];
static int count;

static void *produce(void *unused) {
    (void)unused;
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        // Wait for space before writing directly into the next ring slot
        while (count == 2) check(pthread_cond_wait(&changed, &gate));
        escape_length(blocks[i], &ring[i % 2]);
        ++count;
        check(pthread_cond_signal(&changed));
        check(pthread_mutex_unlock(&gate));
    }
    return NULL;
}

int main(void) {
    pthread_t producer;
    check(pthread_create(&producer, NULL, produce, NULL));
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        while (!count) check(pthread_cond_wait(&changed, &gate));
        actual[i] = ring[i % 2];
        --count;
        check(pthread_cond_signal(&changed));
        check(pthread_mutex_unlock(&gate));
    }
    check(pthread_join(producer, NULL));
    check(pthread_cond_destroy(&changed));
    check(pthread_mutex_destroy(&gate));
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
