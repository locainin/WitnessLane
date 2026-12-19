// Opposite ends of a work deque feed independent statistics combined at shutdown

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern void centroid(const int32_t *input, int32_t *out);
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
    const int32_t expected[4] = {1359, 1359, 300, 397};
    for (int i = 0; i < 4; ++i) {
        if (actual[i] != expected[i]) abort();
    }
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static int front = 0, back = 4;
struct report {
    int from_back;
    int32_t sum, absolute, minimum, maximum;
};

static void *consume(void *arg) {
    struct report *report = arg;
    for (;;) {
        check(pthread_mutex_lock(&gate));
        if (front == back) {
            check(pthread_mutex_unlock(&gate));
            return NULL;
        }
        int index = report->from_back ? --back : front++;
        check(pthread_mutex_unlock(&gate));
        int32_t value;
        centroid(blocks[index], &value);
        report->sum += value;
        report->absolute += value < 0 ? -value : value;
        if (value < report->minimum) report->minimum = value;
        if (value > report->maximum) report->maximum = value;
    }
}

int main(void) {
    // The extrema identities also cover a worker that finds the deque empty
    struct report a = {0, 0, 0, INT32_MAX, INT32_MIN}, b = {1, 0, 0, INT32_MAX, INT32_MIN};
    pthread_t worker;
    check(pthread_create(&worker, NULL, consume, &a));
    consume(&b);
    check(pthread_join(worker, NULL));
    check(pthread_mutex_destroy(&gate));
    actual[0] = a.sum + b.sum;
    actual[1] = a.absolute + b.absolute;
    actual[2] = a.minimum < b.minimum ? a.minimum : b.minimum;
    actual[3] = a.maximum > b.maximum ? a.maximum : b.maximum;
    verify();
}

// Rust code
/*
/// Locate the amplitude centroid in hundredths of a sample
///
/// # Safety
/// Supply eight initialized i32 values and a separate, writable i32
/// Each input is between -9 and 9, and neither region may be modified concurrently
#[unsafe(no_mangle)]
pub unsafe extern "C" fn centroid(input: *const i32, out: *mut i32) {
    // SAFETY: the fixed input block remains readable for the whole call
    let x = unsafe { &*input.cast::<[i32; 8]>() };
    let mut moment = 0;
    let mut mass = 0;
    for (i, sample) in x.iter().enumerate() {
        mass += sample.abs();
        moment += sample.abs() * i as i32;
    }
    let centroid = if mass > 0 { 100 * moment / mass } else { 0 };
    // SAFETY: the caller reserves one aligned output for this result
    unsafe { out.write(centroid) };
}
*/
