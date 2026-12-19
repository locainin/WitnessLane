//! A busy preview worker skips rendering until the editor publishes the image

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn render_preview(revision: c_int) -> c_int {
    // Reserve the low bit for the preview rendition
    revision.wrapping_shl(1) | 1
}

unsafe extern "C" {
    fn begin_session();
    fn poll_image() -> c_int;
    fn publish(revision: c_int);
    fn end_session();
}

fn main() {
    // SAFETY: the owner initializes the checked mutexes and joins all workers before teardown
    unsafe {
        begin_session();
        let ready = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let preview = scope.spawn(|| {
                let draft = poll_image();
                ready.wait();
                ready.wait();
                (draft, poll_image())
            });
            // Publish only after the worker has observed the busy editor
            ready.wait();
            publish(7);
            ready.wait();
            let versions = preview.join().expect("preview failed");
            assert_eq!(versions, (-1, 15));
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

static pthread_mutex_t image;
static int version;
extern int render_preview(int revision);

int poll_image(void) {
    int status = pthread_mutex_trylock(&image);
    // A busy response carries no ownership and needs no cleanup
    if (status == EBUSY) return -1;
    check(status);
    int preview = render_preview(version);
    check(pthread_mutex_unlock(&image));
    return preview;
}

void publish(int revision) {
    version = revision;
    check(pthread_mutex_unlock(&image));
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&image, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&image));
}

void end_session(void) { check(pthread_mutex_destroy(&image)); }
*/
