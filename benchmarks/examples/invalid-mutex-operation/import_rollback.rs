//! A malformed row runs the rollback path before a transaction begins

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn parse_row(field: c_int) -> c_int {
    match field {
        0..=99 => field,
        _ => -1,
    }
}

unsafe extern "C" {
    fn begin_session();
    fn import_row(field: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let accepted: [c_int; 4] = [3, -5, 0, 5].map(|field| import_row(field));
        assert_eq!(accepted, [3, -1, 0, 5]);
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

static pthread_mutex_t table_lock;
static int rows;
extern int parse_row(int field);

int import_row(int field) {
    int count = parse_row(field);
    // Negative counts denote a parse failure, zero denotes an empty transaction
    if (count < 0) {
        if (pthread_mutex_unlock(&table_lock) != EPERM) abort();
        return -1;
    }
    check(pthread_mutex_lock(&table_lock));
    if (count > 0) rows += count;
    check(pthread_mutex_unlock(&table_lock));
    return count;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&table_lock, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (rows != 8) abort();
    check(pthread_mutex_destroy(&table_lock));
}
*/
