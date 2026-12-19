// An append-only stream lets independent subscribers process every committed block

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void zero_crossings(const int32_t *input, int32_t *out);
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
    const int32_t expected[4] = {5, 8, 5, 8};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t appended = PTHREAD_COND_INITIALIZER;
static int count;
static int32_t stream[4];

static void *subscribe(void *arg) {
    int offset = *(int *)arg;
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        while (count <= i) check(pthread_cond_wait(&appended, &gate));
        check(pthread_mutex_unlock(&gate));
        // Published entries never change and each subscriber owns two accumulators
        int32_t value = stream[i];
        if (offset == 0)
            actual[i % 2] += value;
        else
            actual[2 + i / 2] += value;
    }
    return NULL;
}

int main(void) {
    pthread_t channels, segments;
    int a = 0, b = 2;
    check(pthread_create(&channels, NULL, subscribe, &a));
    check(pthread_create(&segments, NULL, subscribe, &b));
    for (int i = 0; i < 4; ++i) {
        zero_crossings(blocks[i], &stream[i]);
        check(pthread_mutex_lock(&gate));
        ++count;
        check(pthread_cond_broadcast(&appended));
        check(pthread_mutex_unlock(&gate));
    }
    check(pthread_join(channels, NULL));
    check(pthread_join(segments, NULL));
    check(pthread_cond_destroy(&appended));
    check(pthread_mutex_destroy(&gate));
    verify();
}

// Rust code
/*
/// Count changes of sign across nonzero samples, ignoring silent gaps
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn zero_crossings(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut previous = 0;
    let mut crossings = 0;
    for &sample in x {
        if sample == 0 {
            continue;
        }
        if sample * previous < 0 {
            crossings += 1;
        }
        previous = sample;
    }
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(crossings) };
}
*/
