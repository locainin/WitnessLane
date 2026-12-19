// Two workers pop jobs under a mutex and compute outside the critical section

#define _XOPEN_SOURCE 700
#include <pthread.h>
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

static pthread_mutex_t queue = PTHREAD_MUTEX_INITIALIZER;
static int pending = 4;
static void *drain(void *unused) {
    (void)unused;
    for (;;) {
        check(pthread_mutex_lock(&queue));
        if (!pending) {
            check(pthread_mutex_unlock(&queue));
            return NULL;
        }
        int index = --pending;
        check(pthread_mutex_unlock(&queue));
        // Popping transfers exclusive access to the corresponding output slot
        latency_quartile(blocks[index], &actual[index]);
    }
}

int main(void) {
    pthread_t first, second;
    check(pthread_create(&first, NULL, drain, NULL));
    check(pthread_create(&second, NULL, drain, NULL));
    check(pthread_join(first, NULL));
    check(pthread_join(second, NULL));
    check(pthread_mutex_destroy(&queue));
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
