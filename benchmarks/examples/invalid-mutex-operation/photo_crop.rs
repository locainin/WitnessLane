//! The renderer tries to release a frame reserved by the editor

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn fit_side(original: c_int, requested: c_int) -> c_int {
    original.min(requested).clamp(0, 2048)
}

unsafe extern "C" {
    fn begin_session();
    fn render_area(width: c_int, height: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        std::thread::scope(|scope| {
            let renderer = scope.spawn(|| render_area(48, 96));
            let pixels = renderer.join().expect("crop failed");
            assert_eq!(pixels, 48 * 48);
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

static pthread_mutex_t frame;
extern int fit_side(int original, int requested);

int render_area(int width, int height) {
    int side = fit_side(width, height);
    // Cropping uses a copy of the dimensions, independent of the frame reservation
    if (pthread_mutex_unlock(&frame) != EPERM) abort();
    return side * side;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&frame, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&frame));
}

void end_session(void) {
    check(pthread_mutex_unlock(&frame));
    check(pthread_mutex_destroy(&frame));
}
*/
