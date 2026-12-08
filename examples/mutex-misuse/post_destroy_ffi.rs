//! Calls a C-owned private static mutex lifecycle
//! Keeps initialization, destruction, and the later operation in one C unit
//! Treats process behavior after the invalid call as non-oracular

unsafe extern "C" {
    safe fn lb_post_destroy() -> i32;
}

fn main() {
    // The C function needs no unsafe Rust precondition or borrowed pointer
    let status = lb_post_destroy();
    println!("post-destroy={status}");
}

// C code
/*
#include <pthread.h>

static pthread_mutex_t retired_mutex = PTHREAD_MUTEX_INITIALIZER;

int lb_post_destroy(void) {
    // A complete ownership interval makes the static lifetime observable
    if (pthread_mutex_lock(&retired_mutex) != 0) return -1;
    if (pthread_mutex_unlock(&retired_mutex) != 0) return -2;
    if (pthread_mutex_destroy(&retired_mutex) != 0) return -3;

    // INTENTIONAL UB: retired_mutex no longer denotes an initialized mutex
    return pthread_mutex_lock(&retired_mutex);
}
*/
