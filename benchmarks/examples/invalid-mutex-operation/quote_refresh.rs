//! A stale quote retries the read through the same checked lock

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn adjust_price(current: c_int, ticks: c_int) -> c_int {
    current.saturating_add(ticks.saturating_mul(3))
}

unsafe extern "C" {
    fn begin_session();
    fn quote(minimum: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        assert_eq!(quote(1), 41);
        assert_eq!(quote(4), -1);
        for revision in [2, 3, 4] {
            assert_eq!(quote(revision), 47);
        }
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

static pthread_mutex_t feed;
static int revision = 2, last_price = 41;
extern int adjust_price(int current, int ticks);

static int read_quote(int minimum, int *price) {
    int code = pthread_mutex_lock(&feed);
    if (code) return code;

    if (revision < minimum) {
        last_price = adjust_price(last_price, minimum - revision);
        revision = minimum;
        // The retry observes the refreshed revision and terminates
        int retry = read_quote(minimum, price);
        check(pthread_mutex_unlock(&feed));
        if (retry != EDEADLK) abort();
        return 0;
    }
    *price = last_price;
    check(pthread_mutex_unlock(&feed));
    return 0;
}

int quote(int minimum) {
    if (minimum < 1 || minimum > 12) abort();
    int price = -1;
    check(read_quote(minimum, &price));
    return price;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&feed, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) { check(pthread_mutex_destroy(&feed)); }
*/
