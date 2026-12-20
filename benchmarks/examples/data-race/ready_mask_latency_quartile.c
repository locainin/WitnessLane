// The collector reuses the output slots with ready bits from the previous batch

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

static void check(int status) {
    if (status) abort();
}

static atomic_uint ready;
static int32_t slots[4];

static void *publish(void *start) {
    for (int i = *(int *)start; i < 4; i += 2) {
        latency_quartile(blocks[i], &slots[i]);
        atomic_fetch_or_explicit(&ready, 1u << i, memory_order_acq_rel);
    }
    return NULL;
}

int main(void) {
    int even = 0, odd = 1;
    publish(&even);
    publish(&odd);
    unsigned previous = atomic_exchange_explicit(&ready, 0, memory_order_acq_rel);

    pthread_t a, b;
    check(pthread_create(&a, NULL, publish, &even));
    check(pthread_create(&b, NULL, publish, &odd));
    // INTENTIONAL UB: the saved mask covers no writes in the current batch
    for (int i = 0; i < 4; ++i) {
        if (previous & (1u << i)) {
            volatile int32_t sample = slots[i];
            (void)sample;
        }
    }
    check(pthread_join(a, NULL));
    check(pthread_join(b, NULL));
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
    // The caller must synchronize access to the output slot
    unsafe { out.write(quartile) };
}
*/
