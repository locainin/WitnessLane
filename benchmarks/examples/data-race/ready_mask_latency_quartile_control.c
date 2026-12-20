// Two writers publish independent completion bits for an opportunistic status snapshot

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern void latency_quartile(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {6, 12, 4, 9, 10, 13, 7, 8},
    {3, 2, 3, 4, 3, 3, 8, 3},
    {1, 19, 4, 16, 20, 18, 9, 13},
    {7, 6, 5, 4, 3, 2, 1, 0},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {10, 3, 18, 5};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static atomic_uint ready;
static int32_t slots[4];
static void *publish(void *start) {
    for (int i = *(int *)start; i < 4; i += 2) {
        latency_quartile(blocks[i], &slots[i]);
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
/// Select the sixth smallest of eight latencies for the nearest-rank upper quartile
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn latency_quartile(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut ranked = *x;
    ranked.sort_unstable();
    let quartile = ranked[5];
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(quartile) };
}
*/
