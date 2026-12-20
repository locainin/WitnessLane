//! A clerk tries to sign off a manifest while the manager still owns it

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn mismatch(expected: c_int, actual: c_int) -> c_int {
    c_int::from(expected != actual)
}

unsafe extern "C" {
    fn begin_session();
    fn open_manifest();
    fn inspect_manifest(delivery: c_int) -> c_int;
    fn sign_off(total: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: each inspection joins before the manager reads the line count and signs off
    unsafe {
        begin_session();
        for (quantity, expected) in [(11, 0), (9, 1)] {
            open_manifest();
            let count = std::thread::scope(|scope| {
                let clerk = scope.spawn(|| inspect_manifest(quantity));
                clerk.join().expect("clerk failed")
            });
            assert_eq!(count, quantity + 9);
            assert_eq!(sign_off(count), expected);
        }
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

static pthread_mutex_t manifest, lines;
static int discrepancies;
extern int mismatch(int expected, int actual);

int inspect_manifest(int delivery) {
    int expected[3] = {5, 9, 4}, actual[3] = {5, delivery, 4};
    int total = 0;
    // The clerk can annotate individual lines but cannot close the entire manifest
    for (int i = 0; i < 3; ++i) {
        check(pthread_mutex_lock(&lines));
        discrepancies += mismatch(expected[i], actual[i]);
        total += actual[i];
        check(pthread_mutex_unlock(&lines));
    }
    if (!discrepancies && pthread_mutex_unlock(&manifest) != EPERM) abort();
    return total;
}

void open_manifest(void) {
    check(pthread_mutex_lock(&manifest));
    discrepancies = 0;
}

int sign_off(int total) {
    int approved = discrepancies == 0 && total == 18;
    check(pthread_mutex_unlock(&manifest));
    return approved;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&manifest, &attr));
    check(pthread_mutex_init(&lines, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {

    check(pthread_mutex_destroy(&lines));
    check(pthread_mutex_destroy(&manifest));
}
*/
