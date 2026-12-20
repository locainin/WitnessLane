// A clerk tries to sign off a manifest while the manager still owns it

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

static void *inspect(void *arg) {
    int *count = arg;
    *count = inspect_manifest(*count);
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&manifest, &attr));
    check(pthread_mutex_init(&lines, &attr));
    check(pthread_mutexattr_destroy(&attr));

    for (int delivery = 8; delivery <= 9; ++delivery) {
        pthread_t clerk;
        int total = delivery;
        open_manifest();
        check(pthread_create(&clerk, NULL, inspect, &total));
        check(pthread_join(clerk, NULL));
        if (total != delivery + 9 || sign_off(total) != (delivery == 9)) abort();
    }

    check(pthread_mutex_destroy(&lines));
    check(pthread_mutex_destroy(&manifest));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn mismatch(expected: c_int, actual: c_int) -> c_int {
    c_int::from(expected != actual)
}
*/
