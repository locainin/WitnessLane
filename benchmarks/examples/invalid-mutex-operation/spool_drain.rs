//! End of spool releases a cursor already closed by the final read

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn bill_blocks(bytes: c_int) -> c_int {
    bytes.saturating_add(3) / 4
}

unsafe extern "C" {
    fn begin_session();
    fn next_job() -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let bills = std::iter::from_fn(|| {
            let blocks = next_job();
            (blocks != 0).then_some(blocks)
        })
        .collect::<Vec<_>>();
        assert_eq!(bills, [2, 1, 3]);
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

static pthread_mutex_t spool;
static const int lengths[] = {5, 2, 11};
static size_t cursor;
extern int bill_blocks(int bytes);

int next_job(void) {
    check(pthread_mutex_lock(&spool));
    int length = cursor < 3 ? lengths[cursor++] : 0;
    check(pthread_mutex_unlock(&spool));
    // Billing runs outside the cursor lock, including the end-of-input path
    if (!length) {
        if (pthread_mutex_unlock(&spool) != EPERM) abort();
        return 0;
    }
    return bill_blocks(length);
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&spool, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) { check(pthread_mutex_destroy(&spool)); }
*/
