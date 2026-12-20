// A raw block exits through the decoder’s shared unlock path

#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>

static void check(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t decoder;
static int encoded_blocks;
extern int unpack_length(int header);

int read_block(int header) {
    if (header < 0 || header > 255) abort();
    int packed = (header & 128) != 0;
    if (packed) {
        check(pthread_mutex_lock(&decoder));
        ++encoded_blocks;
    }
    // Raw blocks carry their byte length directly in the header
    int bytes = packed ? unpack_length(header) : header;
    int status = pthread_mutex_unlock(&decoder);
    if (status != (packed ? 0 : EPERM)) abort();
    return bytes;
}

int main(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&decoder, &attr));
    check(pthread_mutexattr_destroy(&attr));

    int lengths[] = {0x81, 5, 0x83};
    int bytes = 0;
    for (size_t i = 0; i < 3; ++i) bytes += read_block(lengths[i]);
    if (bytes != 29) abort();

    if (encoded_blocks != 2) abort();
    check(pthread_mutex_destroy(&decoder));
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn unpack_length(header: c_int) -> c_int {
    // The encoded length counts four-byte groups, starting at one
    ((header & 127) + 1) * 4
}
*/
