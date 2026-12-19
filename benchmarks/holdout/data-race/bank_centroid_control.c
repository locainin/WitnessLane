// Adjacent blocks contribute to overlapping bins through independent atomic additions

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern void centroid(const int32_t *input, int32_t *out);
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
    const int32_t expected[4] = {709, 697, 650, 662};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static atomic_int bins[4];
static void *scatter(void *arg) {
    for (int i = *(int *)arg; i < 4; i += 2) {
        int32_t value;
        centroid(blocks[i], &value);
        // Every bin receives one contribution from each worker
        atomic_fetch_add_explicit(&bins[i], value, memory_order_relaxed);
        atomic_fetch_add_explicit(&bins[(i + 1) % 4], value, memory_order_relaxed);
    }
    return NULL;
}

int main(void) {
    int even = 0, odd = 1;
    pthread_t worker;
    check(pthread_create(&worker, NULL, scatter, &even));
    scatter(&odd);
    check(pthread_join(worker, NULL));
    for (int i = 0; i < 4; ++i) {
        actual[i] = atomic_load_explicit(&bins[i], memory_order_relaxed);
    }
    verify();
}

// Rust code
/*
/// Locate the amplitude centroid in hundredths of a sample
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn centroid(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut moment = 0;
    let mut mass = 0;
    for (i, sample) in x.iter().enumerate() {
        mass += sample.abs();
        moment += sample.abs() * i as i32;
    }
    let centroid = if mass > 0 { 100 * moment / mass } else { 0 };
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(centroid) };
}
*/
