//! A rolling meter releases the sample lock before calculating a rounded mean

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn rounded_mean(total: c_int, count: c_int) -> c_int {
    if count <= 0 {
        return 0;
    }
    total.saturating_add(count / 2) / count
}

unsafe extern "C" {
    fn begin_session();
    fn record_value(value: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let window = [8, 12, 19, 11, 6].map(|value| record_value(value));
        assert_eq!(window, [8, 10, 13, 14, 12]);
        end_session();
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t meter;
static int values[3], total, samples, cursor;
extern int rounded_mean(int total, int count);

int record_value(int value) {
    if (value < 0 || value > 1000) abort();
    check(pthread_mutex_lock(&meter));
    // Overwriting the oldest slot keeps the total bounded by three samples
    total += value - values[cursor];
    values[cursor] = value;
    cursor = (cursor + 1) % 3;
    if (samples < 3) ++samples;
    int sum = total, count = samples;
    check(pthread_mutex_unlock(&meter));
    return rounded_mean(sum, count);
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&meter, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (samples != 3 || total != values[0] + values[1] + values[2]) abort();
    check(pthread_mutex_destroy(&meter));
}
*/
