//! Delivery reenters the invoice lock during the final batch update

use core::ffi::c_int;

unsafe extern "C" {
    fn open_invoice();
    fn post(amount: c_int) -> c_int;
    fn deliver() -> c_int;
    fn close_invoice(last_status: c_int);
}

/// # Safety
/// The C ledger calls this hook while the invoice is live
#[unsafe(no_mangle)]
pub unsafe extern "C" fn threshold(previous: c_int, total: c_int) -> c_int {
    if previous < 100 && total >= 100 {
        // SAFETY: delivery uses the same live checked ledger as the posting operation
        return unsafe { deliver() };
    }
    0
}

fn main() {
    // SAFETY: only this thread runs the ledger from initialization through teardown
    unsafe {
        open_invoice();
        for amount in [15, 31, 25] {
            assert_eq!(post(amount), 0);
        }
        close_invoice(post(29));
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t ledger;
static int paid;
static int delivered;

extern int threshold(int previous, int total);

static void check(int code) {
    if (code != 0) abort();
}

void open_invoice(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&ledger, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

int post(int amount) {
    check(pthread_mutex_lock(&ledger));
    int previous = paid;
    paid += amount;
    int status = threshold(previous, paid);
    check(pthread_mutex_unlock(&ledger));
    return status;
}

int deliver(void) {
    int status = pthread_mutex_lock(&ledger);
    if (status != 0) return status;
    ++delivered;
    check(pthread_mutex_unlock(&ledger));
    return 0;
}

void close_invoice(int last_status) {
    if (last_status != EDEADLK || delivered != 0 || paid != 100) abort();
    check(pthread_mutex_destroy(&ledger));
}
*/
