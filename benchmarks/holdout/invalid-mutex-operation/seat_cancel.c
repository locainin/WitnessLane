// A duplicate cancellation tries to release a previously refunded seat

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t seats[2];
static unsigned booked;
extern int refund(int seat, int paid);

void book(int seat) {
    if (seat < 0 || seat >= 2 || (booked & (1u << seat))) abort();
    check(pthread_mutex_lock(&seats[seat]));
    booked |= 1u << seat;
}

int cancel_seat(int seat, int paid) {
    if (seat < 0 || seat >= 2) abort();
    unsigned bit = 1u << seat;
    // One booking can produce at most one refund
    if (!(booked & bit)) {
        if (pthread_mutex_unlock(&seats[seat]) != EPERM) abort();
        return 0;
    }
    booked &= ~bit;
    check(pthread_mutex_unlock(&seats[seat]));
    return refund(seat, paid);
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&seats[0], &attr));
    check(pthread_mutex_init(&seats[1], &attr));
    check(pthread_mutexattr_destroy(&attr));

    book(0);
    book(1);
    if (cancel_seat(1, 30) != 28 || cancel_seat(1, 30) != 0) abort();
    if (cancel_seat(0, 50) != 46) abort();

    if (booked) abort();
    check(pthread_mutex_destroy(&seats[1]));
    check(pthread_mutex_destroy(&seats[0]));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn refund(seat: c_int, paid: c_int) -> c_int {
    let fee = if seat == 0 { 4 } else { 2 };
    paid.saturating_sub(fee).max(0)
}
*/
