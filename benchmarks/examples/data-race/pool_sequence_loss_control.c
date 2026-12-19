// Two workers pop jobs under a mutex and compute outside the critical section

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void sequence_loss(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {1, 2, 5, 6, 8, 9, 11, 13},
    {13, 14, 15, 16, 17, 18, 19, 20},
    {0, 4, 8, 12, 16, 20, 24, 28},
    {1, 3, 4, 5, 6, 7, 8, 9},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {5, 0, 21, 1};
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
        sequence_loss(blocks[index], &actual[index]);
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
/// Measure missing sequence numbers between strictly increasing packet IDs
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sequence_loss(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let missing = x.windows(2).map(|pair| pair[1] - pair[0] - 1).sum();
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(missing) };
}
*/
