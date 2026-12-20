// A losing evaluator treats the claim bit as proof that the winner has written the result

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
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

static atomic_bool claimed[4];

static void *evaluate(void *order) {
    bool reverse = *(bool *)order;
    for (int i = 0; i < 4; ++i) {
        int index = reverse ? 3 - i : i;
        if (!atomic_exchange_explicit(&claimed[index], true, memory_order_relaxed)) {
            alarm_edges(blocks[index], &actual[index]);
        } else {
            // INTENTIONAL UB: the winner writes this slot after claiming it
            volatile int32_t cached = actual[index];
            (void)cached;
        }
    }
    return NULL;
}

int main(void) {
    pthread_t worker;
    bool forward = false, reverse = true;
    check(pthread_create(&worker, NULL, evaluate, &reverse));
    evaluate(&forward);
    check(pthread_join(worker, NULL));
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
    // The caller must synchronize access to the output slot
    unsafe { out.write(alarms) };
}
*/
