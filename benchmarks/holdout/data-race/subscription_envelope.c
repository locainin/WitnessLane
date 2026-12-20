// The stream wakes both subscribers when it reserves an entry instead of when it fills it

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void envelope(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {-3, 2, 5, 6, -1, -5, 8, 4},
    {8, 4, 0, -4, -8, -4, 0, 4},
    {0, 0, 3, -1, -1, 3, 0, 0},
    {-9, 7, -5, 3, -1, 0, 6, -8},
};

static void check(int status) {
    if (status) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t appended = PTHREAD_COND_INITIALIZER;
static int count;
static int32_t stream[4];

static void *subscribe(void *arg) {
    int channel_order = *(int *)arg;
    int64_t bins[2] = {0};
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        while (count <= i) check(pthread_cond_wait(&appended, &gate));
        check(pthread_mutex_unlock(&gate));
        // INTENTIONAL UB: the published count includes an unfinished entry
        bins[channel_order ? i % 2 : i / 2] += stream[i];
    }
    volatile int64_t contrast = bins[0] - bins[1];
    (void)contrast;
    return NULL;
}

int main(void) {
    pthread_t channels, segments;
    int a = 1, b = 0;
    check(pthread_create(&channels, NULL, subscribe, &a));
    check(pthread_create(&segments, NULL, subscribe, &b));
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        ++count;
        check(pthread_cond_broadcast(&appended));
        check(pthread_mutex_unlock(&gate));
        envelope(blocks[i], &stream[i]);
    }
    check(pthread_join(channels, NULL));
    check(pthread_join(segments, NULL));
    check(pthread_cond_destroy(&appended));
    check(pthread_mutex_destroy(&gate));
}

// Rust code
/*
/// Track a peak with immediate attack and a one-unit decay per sample
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn envelope(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let level = x.iter().fold(0, |last, sample| sample.abs().max(last - 1));
    // The caller must synchronize access to the output slot
    unsafe { out.write(level) };
}
*/
