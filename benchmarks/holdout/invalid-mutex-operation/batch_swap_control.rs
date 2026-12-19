//! Opposing warehouse transfers acquire the lower bin first

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn batch_size(available: c_int, requested: c_int) -> c_int {
    // Only complete cartons of four can move
    requested.min(available).max(0) / 4 * 4
}

unsafe extern "C" {
    fn begin_session();
    fn transfer(source: c_int, request: c_int);
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let outbound = scope.spawn(|| {
                transfer(0, 9);
                transfer(0, 6);
            });
            let inbound = scope.spawn(|| transfer(1, 7));
            outbound.join().expect("outbound transfer failed");
            inbound.join().expect("inbound transfer failed");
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

static pthread_mutex_t bins[2];
static int stock[2] = {40, 60};
extern int batch_size(int available, int requested);

void transfer(int source, int request) {
    if (source < 0 || source >= 2) abort();
    int target = 1 - source;
    // Both directions follow the same physical order
    check(pthread_mutex_lock(&bins[0]));
    check(pthread_mutex_lock(&bins[1]));
    int moved = batch_size(stock[source], request);
    stock[source] -= moved;
    stock[target] += moved;
    check(pthread_mutex_unlock(&bins[1]));
    check(pthread_mutex_unlock(&bins[0]));
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&bins[0], &attr));
    check(pthread_mutex_init(&bins[1], &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (stock[0] != 32 || stock[1] != 68) abort();
    check(pthread_mutex_destroy(&bins[1]));
    check(pthread_mutex_destroy(&bins[0]));
}
*/
