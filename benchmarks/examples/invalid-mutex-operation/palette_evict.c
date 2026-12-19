// A palette miss invokes eviction while the lookup still owns the cache

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t palette;
static int colors[3] = {12, 7, 25};
extern int choose_victim(int first, int last, int incoming);

int replace_color(int slot, int color) {
    if (slot < 0 || slot >= 3) abort();
    int status = pthread_mutex_lock(&palette);
    if (status) return status;
    colors[slot] = color;
    check(pthread_mutex_unlock(&palette));
    return 0;
}

void lookup(int color) {
    check(pthread_mutex_lock(&palette));
    for (size_t i = 0; i < 3; ++i) {
        if (colors[i] == color) {
            check(pthread_mutex_unlock(&palette));
            return;
        }
    }
    // Capture both candidates before Rust chooses which one to replace
    int first = colors[0], last = colors[2];
    if (choose_victim(first, last, color) != EDEADLK) abort();
    check(pthread_mutex_unlock(&palette));
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&palette, &attr));
    check(pthread_mutexattr_destroy(&attr));

    lookup(7);
    lookup(24);

    if (colors[0] != 12 || colors[1] != 7 || colors[2] != 25) abort();
    check(pthread_mutex_destroy(&palette));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

unsafe extern "C" {
    fn replace_color(slot: c_int, color: c_int) -> c_int;
}

/// # Safety
/// The palette must remain initialized throughout eviction
#[unsafe(no_mangle)]
pub unsafe extern "C" fn choose_victim(first: c_int, last: c_int, incoming: c_int) -> c_int {
    // Preserve the endpoint closer to the incoming shade
    let slot = if first.abs_diff(incoming) > last.abs_diff(incoming) {
        0
    } else {
        2
    };
    // SAFETY: both endpoints are valid slots in the live palette
    unsafe { replace_color(slot, incoming) }
}
*/
