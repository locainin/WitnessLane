// Two workers pop jobs under a mutex and compute outside the critical section

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void overload(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {75, 81, 82, 80, 83, 90, 92, 65},
    {80, 53, 50, 69, 73, 78, 80, 74},
    {81, 82, 83, 84, 85, 86, 87, 88},
    {87, 54, 80, 92, 91, 60, 82, 91},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {3, 0, 8, 2};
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
        overload(blocks[index], &actual[index]);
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
/// Find the longest uninterrupted run above 80 percent utilization
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn overload(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let longest = x
        .split(|&usage| usage <= 80)
        .map(|run| run.len())
        .max()
        .unwrap_or(0) as i32;
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(longest) };
}
*/
