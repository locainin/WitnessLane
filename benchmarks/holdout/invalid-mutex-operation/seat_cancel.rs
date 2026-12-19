//! A duplicate cancellation tries to release a previously refunded seat

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn refund(seat: c_int, paid: c_int) -> c_int {
    let fee = if seat == 0 { 4 } else { 2 };
    paid.saturating_sub(fee).max(0)
}

unsafe extern "C" {
    fn begin_session();
    fn book(seat: c_int);
    fn cancel_seat(seat: c_int, paid: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        book(0);
        book(1);
        let refunds = [(0, 45), (0, 45), (1, 32)].map(|(seat, paid)| cancel_seat(seat, paid));
        assert_eq!(refunds, [41, 0, 30]);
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

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&seats[0], &attr));
    check(pthread_mutex_init(&seats[1], &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (booked) abort();
    check(pthread_mutex_destroy(&seats[1]));
    check(pthread_mutex_destroy(&seats[0]));
}
*/
