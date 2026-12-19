//! The audit collects matching rows and redacts them after closing the cursor

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn requires_redaction(level: c_int, cutoff: c_int) -> c_int {
    c_int::from(level >= cutoff && level != 0)
}

unsafe extern "C" {
    fn begin_session();
    fn audit(cutoff: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let counts = [12, 10, 7].map(|level| audit(level));
        assert_eq!(counts, [0, 0, 1]);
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

static pthread_mutex_t records;
static int severity[4] = {2, 1, 8, 3};
extern int requires_redaction(int level, int cutoff);

static void redact(int row) {
    check(pthread_mutex_lock(&records));
    severity[row] = 0;
    check(pthread_mutex_unlock(&records));
}

int audit(int cutoff) {
    int pending[4], hits = 0;
    check(pthread_mutex_lock(&records));
    for (int i = 0; i < 4; ++i) {
        if (requires_redaction(severity[i], cutoff)) pending[hits++] = i;
    }
    check(pthread_mutex_unlock(&records));
    // The single editor keeps the row indices stable between these passes
    for (int i = 0; i < hits; ++i) redact(pending[i]);
    return hits;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&records, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (severity[0] != 2 || severity[1] != 1 || severity[2] != 0 || severity[3] != 3) abort();
    check(pthread_mutex_destroy(&records));
}
*/
