// A malformed row runs the rollback path before a transaction begins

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

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&table_lock, &attr));
    check(pthread_mutexattr_destroy(&attr));

    if (import_row(8) != 8 || import_row(104) != -1 || import_row(0) != 0) abort();

    if (rows != 8) abort();
    check(pthread_mutex_destroy(&table_lock));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn parse_row(field: c_int) -> c_int {
    match field {
        0..=99 => field,
        _ => -1,
    }
}
*/
