// A failed trailer inspection includes the rejected bay in rollback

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

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&bays[0], &attr));
    check(pthread_mutex_init(&bays[1], &attr));
    check(pthread_mutex_init(&bays[2], &attr));
    check(pthread_mutexattr_destroy(&attr));

    if (load_trailer(410, 800, 650) != -1) abort();
    if (load_trailer(410, 800, 590) != 1800) abort();

    check(pthread_mutex_destroy(&bays[2]));
    check(pthread_mutex_destroy(&bays[1]));
    check(pthread_mutex_destroy(&bays[0]));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn within_limit(bay: c_int, weight: c_int) -> c_int {
    let limit = if bay == 1 { 900 } else { 600 };
    c_int::from((0..=limit).contains(&weight))
}
*/
