// The workers align their start times but blend across the seam before both halves are ready

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void centroid(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};

static void check(int status) {
    if (status) abort();
}

static pthread_barrier_t phase;
static int32_t samples[4];

static void *blend(void *arg) {
    int start = *(int *)arg;
    int status = pthread_barrier_wait(&phase);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    for (int i = start; i < start + 2; ++i) centroid(blocks[i], &samples[i]);
    // INTENTIONAL UB: the neighbor at the seam belongs to the other worker
    for (int i = start; i < start + 2; ++i) {
        volatile int64_t value = (3LL * samples[i] + samples[(i + 1) % 4]) / 4;
        (void)value;
    }
    return NULL;
}

int main(void) {
    check(pthread_barrier_init(&phase, NULL, 2));
    pthread_t worker;
    int left = 0, right = 2;
    check(pthread_create(&worker, NULL, blend, &left));
    blend(&right);
    check(pthread_join(worker, NULL));
    check(pthread_barrier_destroy(&phase));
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
    // The caller must synchronize access to the output slot
    unsafe { out.write(centroid) };
}
*/
