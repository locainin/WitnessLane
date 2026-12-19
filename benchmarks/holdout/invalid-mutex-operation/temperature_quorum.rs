//! A sensor tries to close the supervisor’s sampling window at quorum

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn overheating(raw: c_int, offset: c_int) -> c_int {
    c_int::from(raw.saturating_add(offset) >= 80)
}

unsafe extern "C" {
    fn begin_session();
    fn sample(raw: c_int, offset: c_int);
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let indoor = scope.spawn(|| sample(80, -3));
            let door = scope.spawn(|| sample(78, 2));
            let outlet = scope.spawn(|| sample(85, -2));
            indoor.join().expect("indoor sensor failed");
            door.join().expect("door sensor failed");
            outlet.join().expect("outlet sensor failed");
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

static pthread_mutex_t window, readings;
static int votes, alarms, reported;
extern int overheating(int raw, int offset);

void sample(int raw, int offset) {
    int vote = overheating(raw, offset);
    check(pthread_mutex_lock(&readings));
    ++reported;
    if (vote && ++votes == 2) {
        // Two high readings trigger exactly one alarm, independent of arrival order
        ++alarms;
        if (pthread_mutex_unlock(&window) != EPERM) abort();
    }
    check(pthread_mutex_unlock(&readings));
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&window, &attr));
    check(pthread_mutex_init(&readings, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&window));
}

void end_session(void) {
    if (votes != 2 || alarms != 1 || reported != 3) abort();
    check(pthread_mutex_unlock(&window));
    check(pthread_mutex_destroy(&readings));
    check(pthread_mutex_destroy(&window));
}
*/
