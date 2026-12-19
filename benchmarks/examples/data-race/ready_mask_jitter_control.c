// Two writers publish independent completion bits for an opportunistic status snapshot

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern void jitter(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {0, 4, 7, 13, 14, 18, 21, 25},
    {3, 6, 9, 12, 15, 18, 21, 24},
    {1, 2, 4, 7, 11, 16, 22, 29},
    {0, 1, 8, 9, 16, 17, 24, 25},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {14, 0, 6, 36};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static atomic_uint ready;
static int32_t slots[4];
static void *publish(void *start) {
    for (int i = *(int *)start; i < 4; i += 2) {
        jitter(blocks[i], &slots[i]);
        // Chain both producers' publications through the atomic read-modify-write
        atomic_fetch_or_explicit(&ready, 1u << i, memory_order_acq_rel);
    }
    return NULL;
}

int main(void) {
    int even = 0, odd = 1;
    pthread_t worker;
    check(pthread_create(&worker, NULL, publish, &odd));
    publish(&even);
    unsigned mask = atomic_load_explicit(&ready, memory_order_acquire);
    for (int i = 0; i < 4; ++i) {
        if (mask & (1u << i)) actual[i] = slots[i];
    }
    check(pthread_join(worker, NULL));
    // Only the join guarantees publication of the blocks absent from the snapshot
    for (int i = 0; i < 4; ++i) {
        if (!(mask & (1u << i))) actual[i] = slots[i];
    }
    verify();
}

// Rust code
/*
/// Accumulate the absolute change between consecutive interarrival times
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jitter(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut last = x[1] - x[0];
    let mut jitter = 0;
    for pair in x[1..].windows(2) {
        let interval = pair[1] - pair[0];
        jitter += (interval - last).abs();
        last = interval;
    }
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(jitter) };
}
*/
