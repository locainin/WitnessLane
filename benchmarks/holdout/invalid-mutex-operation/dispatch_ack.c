// The worker tries to clear a reservation that still belongs to the dispatcher

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static pthread_mutex_t reservation;
static int acknowledgement;

extern int process_ticket(int code);
extern int finalize_ticket(int acknowledgement);

static void check(int code) {
    if (code != 0) abort();
}

int release_reservation(void) {
    return pthread_mutex_unlock(&reservation);
}

static void *pack(void *unused) {
    (void)unused;
    acknowledgement = process_ticket(21);
    // The receipt carries the job number but cannot transfer mutex ownership
    if (finalize_ticket(acknowledgement) != EPERM) abort();
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&reservation, &attr));
    check(pthread_mutexattr_destroy(&attr));

    pthread_t worker;
    check(pthread_mutex_lock(&reservation));
    check(pthread_create(&worker, NULL, pack, NULL));
    // Joining publishes the worker's response before the dispatcher reads it
    check(pthread_join(worker, NULL));
    if (acknowledgement != 43) abort();
    check(finalize_ticket(acknowledgement));
    check(pthread_mutex_destroy(&reservation));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

unsafe extern "C" {
    fn release_reservation() -> c_int;
}

#[unsafe(no_mangle)]
pub extern "C" fn process_ticket(code: c_int) -> c_int {
    code.wrapping_mul(2) | 1
}

/// # Safety
/// The dispatcher keeps the checked reservation initialized until every receipt returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn finalize_ticket(acknowledgement: c_int) -> c_int {
    if acknowledgement & 1 == 0 {
        return -1;
    }
    // SAFETY: the initialized error-checking mutex rejects a nonowner with EPERM
    unsafe { release_reservation() }
}
*/
