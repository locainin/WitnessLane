// An audit cursor tries to redact a record while scanning its table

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

static int redact(int row) {
    int status = pthread_mutex_lock(&records);
    if (status) return status;
    severity[row] = 0;
    check(pthread_mutex_unlock(&records));
    return 0;
}

int audit(int cutoff) {
    int hits = 0;
    check(pthread_mutex_lock(&records));
    for (int i = 0; i < 4; ++i) {
        if (!requires_redaction(severity[i], cutoff)) continue;
        // The cursor still owns the table when the editor requests it
        ++hits;
        if (redact(i) != EDEADLK) abort();
    }
    check(pthread_mutex_unlock(&records));
    return hits;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&records, &attr));
    check(pthread_mutexattr_destroy(&attr));

    if (audit(9) != 0 || audit(6) != 1) abort();

    if (severity[0] != 2 || severity[1] != 1 || severity[2] != 8 || severity[3] != 3) abort();
    check(pthread_mutex_destroy(&records));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn requires_redaction(level: c_int, cutoff: c_int) -> c_int {
    c_int::from(level >= cutoff && level != 0)
}
*/
