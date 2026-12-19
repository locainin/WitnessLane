// An old expiration notice clears an idle replacement lease

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t lease;
static int generation;
extern int expiry_due(int now, int deadline);

int reserve_slot(void) {
    check(pthread_mutex_lock(&lease));
    return ++generation;
}

void expire_slot(int id, int now, int deadline) {
    if (!expiry_due(now, deadline)) return;
    // Delayed timers can arrive after a replacement lease has ended
    if (id != generation) {
        if (pthread_mutex_unlock(&lease) != EPERM) abort();
        return;
    }
    check(pthread_mutex_unlock(&lease));
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&lease, &attr));
    check(pthread_mutexattr_destroy(&attr));

    int old = reserve_slot();
    expire_slot(old, 4, 5);
    expire_slot(old, 5, 5);
    int current = reserve_slot();
    if (current == old) abort();
    expire_slot(current, 9, 8);
    expire_slot(old, 10, 5);

    check(pthread_mutex_destroy(&lease));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn expiry_due(now: c_int, deadline: c_int) -> c_int {
    c_int::from(now >= deadline)
}
*/
