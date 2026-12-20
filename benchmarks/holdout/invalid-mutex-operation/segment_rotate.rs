//! Rotation starts a second writer while appending a segment boundary

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn rotate_after(record_bytes: c_int, occupied: c_int) -> c_int {
    c_int::from(record_bytes.saturating_add(occupied) >= 64)
}

unsafe extern "C" {
    fn begin_session();
    fn append_record(length: c_int) -> c_int;
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        assert_eq!(append_record(63), 0);
        assert_eq!(append_record(1), 64);
        assert_eq!(append_record(5), 64);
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

static pthread_mutex_t writer, catalog;
static int segment_bytes, archived_bytes;
extern int rotate_after(int record_bytes, int occupied);

static void rotate_segment(void) {
    check(pthread_mutex_lock(&catalog));
    archived_bytes += segment_bytes;
    segment_bytes = 0;
    check(pthread_mutex_unlock(&catalog));
}

int append_record(int length) {
    if (length <= 0 || length > 64) abort();
    check(pthread_mutex_lock(&writer));
    int full = rotate_after(length, segment_bytes);
    segment_bytes += length;
    if (full) {
        // A full segment belongs in the archive before the next append
        if (pthread_mutex_lock(&writer) != EDEADLK) abort();
        check(pthread_mutex_unlock(&writer));
        // Retry rotation as a separate maintenance job
        check(pthread_mutex_lock(&writer));
        rotate_segment();
    }
    check(pthread_mutex_unlock(&writer));
    return archived_bytes;
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&writer, &attr));
    check(pthread_mutex_init(&catalog, &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (archived_bytes != 64 || segment_bytes != 5) abort();
    check(pthread_mutex_destroy(&catalog));
    check(pthread_mutex_destroy(&writer));
}
*/
