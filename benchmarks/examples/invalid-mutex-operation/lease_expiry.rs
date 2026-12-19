//! An old expiration notice clears an idle replacement lease

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn expiry_due(now: c_int, deadline: c_int) -> c_int {
    c_int::from(now >= deadline)
}

unsafe extern "C" {
    fn begin_session();
    fn reserve_slot() -> c_int;
    fn expire_slot(id: c_int, now: c_int, deadline: c_int);
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let mut history = Vec::new();
        for deadline in [4, 8, 12] {
            let id = reserve_slot();
            history.push(id);
            expire_slot(id, deadline - 1, deadline);
            expire_slot(id, deadline, deadline);
        }
        assert_eq!(history, [1, 2, 3]);
        expire_slot(history[1], 14, 8);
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

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&lease, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) { check(pthread_mutex_destroy(&lease)); }
*/
