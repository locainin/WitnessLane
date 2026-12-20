//! Two logical pages map to one physical stripe during a merge

use core::ffi::c_int;

#[unsafe(no_mangle)]
pub extern "C" fn stripe(page: c_int) -> c_int {
    page & 1
}

unsafe extern "C" {
    fn begin_session();
    fn merge_pages(destination: c_int, source: c_int);
    fn end_session();
}

fn main() {
    // SAFETY: one thread owns the initialized state until teardown
    unsafe {
        begin_session();
        for source in [1, 2] {
            merge_pages(0, source);
        }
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

static pthread_mutex_t stripes[2];
static int pages[4] = {2, 3, 5, 7};
extern int stripe(int page);

void merge_pages(int destination, int source) {
    if (destination < 0 || destination >= 4 || source < 0 || source >= 4 || destination == source)
        abort();
    int a = stripe(destination), b = stripe(source);
    // Physical ownership follows the stripe mapping, not the logical page number
    check(pthread_mutex_lock(&stripes[a]));
    int result = pthread_mutex_lock(&stripes[b]);
    if (a == b) {
        if (result != EDEADLK) abort();
        check(pthread_mutex_unlock(&stripes[a]));
        return;
    }
    check(result);
    pages[destination] += pages[source];
    pages[source] = 0;
    if (a != b) check(pthread_mutex_unlock(&stripes[b]));
    check(pthread_mutex_unlock(&stripes[a]));
}

void begin_session(void) {
    pthread_mutexattr_t attr;
    check(pthread_mutexattr_init(&attr));
    check(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK));
    check(pthread_mutex_init(&stripes[0], &attr));
    check(pthread_mutex_init(&stripes[1], &attr));
    check(pthread_mutexattr_destroy(&attr));
}

void end_session(void) {
    if (pages[0] != 5 || pages[2] != 5 || pages[1] != 0 || pages[3] != 7) abort();
    check(pthread_mutex_destroy(&stripes[1]));
    check(pthread_mutex_destroy(&stripes[0]));
}
*/
