// A busy preview worker skips rendering until the editor publishes the image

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

static void *preview(void *output) {
    int *value = output;
    *value = poll_image();
    return NULL;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&image, &attr));
    check(pthread_mutexattr_destroy(&attr));
    check(pthread_mutex_lock(&image));

    pthread_t previewer;
    int draft = 0;
    check(pthread_create(&previewer, NULL, preview, &draft));
    check(pthread_join(previewer, NULL));
    if (draft != -1) abort();
    publish(12);
    if (poll_image() != 25) abort();

    check(pthread_mutex_destroy(&image));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn render_preview(revision: c_int) -> c_int {
    // Reserve the low bit for the preview rendition
    revision.wrapping_shl(1) | 1
}
*/
