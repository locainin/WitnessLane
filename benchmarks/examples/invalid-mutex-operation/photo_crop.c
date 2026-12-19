// The renderer tries to release a frame reserved by the editor

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t frame;
extern int fit_side(int original, int requested);

int render_area(int width, int height) {
    int side = fit_side(width, height);
    // Cropping uses a copy of the dimensions, independent of the frame reservation
    if (pthread_mutex_unlock(&frame) != EPERM) abort();
    return side * side;
}

static void *crop(void *output) {
    int *area = output;
    *area = render_area(96, 64);
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&frame, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&frame));

    pthread_t renderer;
    int area = 0;
    check(pthread_create(&renderer, NULL, crop, &area));
    check(pthread_join(renderer, NULL));
    if (area != 4096) abort();

    check(pthread_mutex_unlock(&frame));
    check(pthread_mutex_destroy(&frame));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn fit_side(original: c_int, requested: c_int) -> c_int {
    original.min(requested).clamp(0, 2048)
}
*/
