// A rolling meter releases the sample lock before calculating a rounded mean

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

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&meter, &attr));
    check(pthread_mutexattr_destroy(&attr));

    int samples_in[] = {4, 9, 12, 3};
    int means[] = {4, 7, 8, 8};
    for (int i = 0; i < 4; ++i)
        if (record_value(samples_in[i]) != means[i]) abort();

    if (samples != 3 || total != values[0] + values[1] + values[2]) abort();
    check(pthread_mutex_destroy(&meter));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn rounded_mean(total: c_int, count: c_int) -> c_int {
    if count <= 0 {
        return 0;
    }
    total.saturating_add(count / 2) / count
}
*/
