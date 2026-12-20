// The right scan caches its carry before waiting for the left prefix

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void dynamic_range(const int32_t *input, int32_t *out);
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
static pthread_cond_t complete = PTHREAD_COND_INITIALIZER;
static int ready;
static int32_t prefix[4];

static void scan_pair(int i) {
    dynamic_range(blocks[i], &prefix[i]);
    dynamic_range(blocks[i + 1], &prefix[i + 1]);
    prefix[i + 1] += prefix[i];
}

static void *scan_right(void *unused) {
    (void)unused;
    scan_pair(2);
    // INTENTIONAL UB: the later wait cannot order this speculative read
    int32_t carry = prefix[1];
    check(pthread_mutex_lock(&gate));
    while (!ready) check(pthread_cond_wait(&complete, &gate));
    check(pthread_mutex_unlock(&gate));
    for (int i = 2; i < 4; ++i) {
        volatile int64_t value = (int64_t)prefix[i] + carry;
        (void)value;
    }
    return NULL;
}

int main(void) {
    pthread_t right;
    check(pthread_create(&right, NULL, scan_right, NULL));
    scan_pair(0);
    check(pthread_mutex_lock(&gate));
    ready = 1;
    check(pthread_cond_signal(&complete));
    check(pthread_mutex_unlock(&gate));
    check(pthread_join(right, NULL));
    check(pthread_cond_destroy(&complete));
    check(pthread_mutex_destroy(&gate));
}

// Rust code
/*
/// Compute the peak-to-peak amplitude including both polarities
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dynamic_range(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut low = x[0];
    let mut high = x[0];
    for &sample in &x[1..] {
        low = low.min(sample);
        high = high.max(sample);
    }
    let range = high - low;
    // The caller must synchronize access to the output slot
    unsafe { out.write(range) };
}
*/
