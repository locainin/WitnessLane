//! A raw block exits through the decoder’s shared unlock path

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn unpack_length(header: c_int) -> c_int {
    // The encoded length counts four-byte groups, starting at one
    ((header & 127) + 1) * 4
}

unsafe extern "C" {
    fn begin_session();
    fn read_block(header: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        let sizes = [6, 0x80, 0x84].map(|header| read_block(header));
        assert_eq!(sizes, [6, 4, 20]);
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

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&decoder, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (encoded_blocks != 2) abort();
    check(pthread_mutex_destroy(&decoder));
}
*/
