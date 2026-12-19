//! A failed trailer inspection includes the rejected bay in rollback

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn within_limit(bay: c_int, weight: c_int) -> c_int {
    let limit = if bay == 1 { 900 } else { 600 };
    c_int::from((0..=limit).contains(&weight))
}

unsafe extern "C" {
    fn begin_session();
    fn load_trailer(front: c_int, center: c_int, rear: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        assert_eq!(load_trailer(500, 950, 200), -1);
        let cargo = [400, 750, 350];
        assert_eq!(
            load_trailer(cargo[0], cargo[1], cargo[2]),
            cargo.iter().sum::<i32>()
        );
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

static pthread_mutex_t bays[3];
extern int within_limit(int bay, int weight);

int load_trailer(int front, int center, int rear) {
    int weight[3] = {front, center, rear};
    int held = 0, total = 0;
    for (; held < 3; ++held) {
        if (!within_limit(held, weight[held])) {
            // Inspecting a bay precedes its reservation
            if (pthread_mutex_unlock(&bays[held]) != EPERM) abort();
            total = -1;
            break;
        }
        check(pthread_mutex_lock(&bays[held]));
        total += weight[held];
    }
    while (held > 0) check(pthread_mutex_unlock(&bays[--held]));
    return total;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&bays[0], &attr));
    check(pthread_mutex_init(&bays[1], &attr));
    check(pthread_mutex_init(&bays[2], &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {

    check(pthread_mutex_destroy(&bays[2]));
    check(pthread_mutex_destroy(&bays[1]));
    check(pthread_mutex_destroy(&bays[0]));
}
*/
