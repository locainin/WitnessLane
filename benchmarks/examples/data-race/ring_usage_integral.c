// The receiver returns two slots to the producer before copying the buffered values

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void usage_integral(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {1, 4, 2, 3, 9, 5, 1, 6},
    {4, 2, 0, 3, 1, 3, 8, 1},
    {2, 6, 1, 6, 0, 0, 3, 6},
    {6, 0, 9, 1, 2, 2, 5, 5},
};

static void check(int status) {
    if (status) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int32_t ring[2];
static int count;

static void *produce(void *unused) {
    (void)unused;
    for (int i = 0; i < 2; ++i) usage_integral(blocks[i], &ring[i]);
    check(pthread_mutex_lock(&gate));
    count = 2;
    check(pthread_cond_signal(&changed));
    while (count) check(pthread_cond_wait(&changed, &gate));
    check(pthread_mutex_unlock(&gate));
    // The second batch wraps around and reuses both slots
    for (int i = 2; i < 4; ++i) usage_integral(blocks[i], &ring[i % 2]);
    return NULL;
}

int main(void) {
    pthread_t producer;
    check(pthread_create(&producer, NULL, produce, NULL));
    check(pthread_mutex_lock(&gate));
    while (!count) check(pthread_cond_wait(&changed, &gate));
    const int32_t *borrowed = ring;
    count = 0;
    check(pthread_cond_signal(&changed));
    check(pthread_mutex_unlock(&gate));
    // INTENTIONAL UB: the producer can overwrite both borrowed entries
    for (int i = 0; i < 2; ++i) {
        volatile int32_t value = borrowed[i];
        (void)value;
    }
    check(pthread_join(producer, NULL));
    check(pthread_cond_destroy(&changed));
    check(pthread_mutex_destroy(&gate));
}

// Rust code
/*
/// Integrate four rate samples weighted by their respective durations
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn usage_integral(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let total = x.chunks_exact(2).map(|sample| sample[0] * sample[1]).sum();
    // The caller must synchronize access to the output slot
    unsafe { out.write(total) };
}
*/
