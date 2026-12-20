// A sensor tries to close the supervisor’s sampling window at quorum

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

static void *read_sensor(void *arg) {
    int *data = arg;
    sample(data[0], data[1]);
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&window, &attr));
    check(pthread_mutex_init(&readings, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&window));

    pthread_t sensors[3];
    int samples[3][2] = {{81, -1}, {82, 1}, {79, 0}};
    for (int i = 0; i < 3; ++i) check(pthread_create(&sensors[i], NULL, read_sensor, samples[i]));
    for (int i = 0; i < 3; ++i) check(pthread_join(sensors[i], NULL));

    if (votes != 2 || alarms != 1 || reported != 3) abort();
    check(pthread_mutex_unlock(&window));
    check(pthread_mutex_destroy(&readings));
    check(pthread_mutex_destroy(&window));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn overheating(raw: c_int, offset: c_int) -> c_int {
    c_int::from(raw.saturating_add(offset) >= 80)
}
*/
