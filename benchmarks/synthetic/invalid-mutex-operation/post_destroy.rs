//! Rust checks that the C teardown succeeded before issuing the labeled request

unsafe extern "C" {
    fn retire_mutex() -> i32;
    fn request_retired() -> i32;
}

fn main() {
    // SAFETY: the only owner retires a live, initially unlocked mutex once
    assert_eq!(unsafe { retire_mutex() }, 0);

    // INTENTIONAL UB: the test uses a destroyed mutex regardless of the return code
    let _ = unsafe { request_retired() };
}

// C code
/*
#include <pthread.h>

static pthread_mutex_t retired_mutex = PTHREAD_MUTEX_INITIALIZER;

int retire_mutex(void) {
    // A complete ownership interval makes the static lifetime observable
    if (pthread_mutex_lock(&retired_mutex) != 0) return -1;
    if (pthread_mutex_unlock(&retired_mutex) != 0) return -2;
    return pthread_mutex_destroy(&retired_mutex);
}

int request_retired(void) {
    // INTENTIONAL UB: retired_mutex no longer denotes an initialized mutex
    return pthread_mutex_lock(&retired_mutex);
}
*/
