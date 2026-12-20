// The paid-in-full callback tries to lock the invoice during its own update

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t invoice;
static int balance = 100;
static int receipts;

extern int notify_balance(int remaining);

static void check(int code) {
    if (code != 0) abort();
}

int issue_receipt(void) {
    int status = pthread_mutex_lock(&invoice);
    if (status != 0) return status;
    if (balance != 0) abort();
    ++receipts;
    check(pthread_mutex_unlock(&invoice));
    return 0;
}

static int pay(int amount) {
    check(pthread_mutex_lock(&invoice));
    balance -= amount;
    int remaining = balance;
    int status = notify_balance(remaining);
    // A rejected callback leaves the original ownership intact
    check(pthread_mutex_unlock(&invoice));
    return status;
}

int main(void) {
    pthread_mutexattr_t config;
    check(pthread_mutexattr_init(&config));
    check(pthread_mutexattr_settype(&config, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&invoice, &config));
    check(pthread_mutexattr_destroy(&config));

    // Only the final instalment invokes the receipt writer
    check(pay(60));
    if (receipts != 0) abort();
    if (pay(40) != EDEADLK) abort();
    if (balance != 0 || receipts != 0) abort();
    check(pthread_mutex_destroy(&invoice));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

unsafe extern "C" {
    fn issue_receipt() -> c_int;
}

/// # Safety
/// The caller keeps the invoice mutex initialized throughout the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn notify_balance(remaining: c_int) -> c_int {
    if remaining != 0 {
        return 0;
    }
    // SAFETY: the caller retains the checked invoice mutex while this hook runs
    unsafe { issue_receipt() }
}
*/
