//! The final relay hop tries to release the upstream port

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn decrement_ttl(ttl: c_int) -> c_int {
    ttl.saturating_sub(1).max(0)
}

unsafe extern "C" {
    fn begin_session();
    fn relay(ttl: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let upstream = scope.spawn(|| [4, 2].map(|ttl| relay(ttl)));
            let budgets = upstream.join().expect("packet relay failed");
            assert_eq!(budgets, [2, 0]);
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

static pthread_mutex_t port;
extern int decrement_ttl(int ttl);

static void *forward(void *arg) {
    int *ttl = arg;
    *ttl = decrement_ttl(*ttl);
    // A downstream hop can exhaust the packet budget while the relay owns the port
    if (*ttl == 0 && pthread_mutex_unlock(&port) != EPERM) abort();
    return NULL;
}

int relay(int ttl) {
    pthread_t downstream;
    check(pthread_mutex_lock(&port));
    int remaining = decrement_ttl(ttl);
    if (remaining > 0) {
        check(pthread_create(&downstream, NULL, forward, &remaining));
        check(pthread_join(downstream, NULL));
    }
    check(pthread_mutex_unlock(&port));
    return remaining;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&port, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) { check(pthread_mutex_destroy(&port)); }
*/
