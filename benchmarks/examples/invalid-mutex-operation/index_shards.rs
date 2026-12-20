//! The last index writer tries to release the publisher’s snapshot

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn indexed_terms(mask: c_int) -> c_int {
    (mask as u32).count_ones() as c_int
}

unsafe extern "C" {
    fn begin_session();
    fn write_shard(mask: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let west = scope.spawn(|| write_shard(0x11));
            let east = scope.spawn(|| write_shard(0x2e));
            let first = west.join().expect("western shard failed");
            let second = east.join().expect("eastern shard failed");
            assert_eq!((first, second), (2, 4));
        });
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

static pthread_mutex_t snapshot, progress;
static int completed;
extern int indexed_terms(int mask);

int write_shard(int mask) {
    int count = indexed_terms(mask);
    check(pthread_mutex_lock(&progress));
    ++completed;
    // Arrival order varies, but exactly one worker observes completion
    if (completed == 2 && pthread_mutex_unlock(&snapshot) != EPERM) abort();
    check(pthread_mutex_unlock(&progress));
    return count;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&snapshot, &attr));
    check(pthread_mutex_init(&progress, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&snapshot));
}

void end_session(void) {
    if (completed != 2) abort();
    check(pthread_mutex_unlock(&snapshot));
    check(pthread_mutex_destroy(&progress));
    check(pthread_mutex_destroy(&snapshot));
}
*/
