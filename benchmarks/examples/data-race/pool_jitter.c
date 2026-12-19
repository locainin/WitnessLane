// The coordinator mistakes an empty queue for completion of the last job

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void jitter(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {0, 4, 7, 13, 14, 18, 21, 25},
    {3, 6, 9, 12, 15, 18, 21, 24},
    {1, 2, 4, 7, 11, 16, 22, 29},
    {0, 1, 8, 9, 16, 17, 24, 25},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {14, 0, 6, 36};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t queue = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t empty = PTHREAD_COND_INITIALIZER;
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
        if (!pending) check(pthread_cond_signal(&empty));
        check(pthread_mutex_unlock(&queue));
        jitter(blocks[index], &actual[index]);
        if (!index) return NULL;
    }
}

int main(void) {
    pthread_t first, second;
    check(pthread_create(&first, NULL, drain, NULL));
    check(pthread_create(&second, NULL, drain, NULL));
    check(pthread_mutex_lock(&queue));
    while (pending) check(pthread_cond_wait(&empty, &queue));
    // INTENTIONAL UB: the job for slot zero runs outside the queue lock
    volatile int32_t last = actual[0];
    (void)last;
    check(pthread_mutex_unlock(&queue));
    check(pthread_join(first, NULL));
    check(pthread_join(second, NULL));
    check(pthread_cond_destroy(&empty));
    check(pthread_mutex_destroy(&queue));
    verify();
}

// Rust code
/*
/// Accumulate the absolute change between consecutive interarrival times
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jitter(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut last = x[1] - x[0];
    let mut jitter = 0;
    for pair in x[1..].windows(2) {
        let interval = pair[1] - pair[0];
        jitter += (interval - last).abs();
        last = interval;
    }
    // The caller must synchronize access to the output slot
    unsafe { out.write(jitter) };
}
*/
