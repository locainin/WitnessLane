// A two-slot FIFO applies backpressure while the receiver drains results in order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void alarm_edges(const int32_t *input, int32_t *out);
static const int32_t blocks[4][8] = {
    {3, 4, 5, 6, 8, 12, 1, 0},
    {0, 5, 0, 5, 0, 5, 0, 5},
    {1, 2, 3, 8, 9, 0, 8, 3},
    {7, 7, 7, 7, 7, 7, 7, 7},
};
static int32_t actual[4];

static void check(int status) {
    if (status) abort();
}

static void verify(void) {
    const int32_t expected[4] = {2, 4, 0, 1};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int32_t ring[2];
static int count;

static void *produce(void *unused) {
    (void)unused;
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        // Wait for space before writing directly into the next ring slot
        while (count == 2) check(pthread_cond_wait(&changed, &gate));
        alarm_edges(blocks[i], &ring[i % 2]);
        ++count;
        check(pthread_cond_signal(&changed));
        check(pthread_mutex_unlock(&gate));
    }
    return NULL;
}

int main(void) {
    pthread_t producer;
    check(pthread_create(&producer, NULL, produce, NULL));
    for (int i = 0; i < 4; ++i) {
        check(pthread_mutex_lock(&gate));
        while (!count) check(pthread_cond_wait(&changed, &gate));
        actual[i] = ring[i % 2];
        --count;
        check(pthread_cond_signal(&changed));
        check(pthread_mutex_unlock(&gate));
    }
    check(pthread_join(producer, NULL));
    check(pthread_cond_destroy(&changed));
    check(pthread_mutex_destroy(&gate));
    verify();
}

// Rust code
/*
/// Count rising edges of alarm bit 2 with the line initially low
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is a byte, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alarm_edges(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut previous = false;
    let mut alarms = 0;
    for status in x {
        let active = status & 4 != 0;
        if active && !previous {
            alarms += 1;
        }
        previous = active;
    }
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(alarms) };
}
*/
