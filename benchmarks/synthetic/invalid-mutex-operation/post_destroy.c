// Destroys private static mutex storage on the main thread
// Places a harmless Rust call between destruction and the invalid operation
// Keeps every mutex pointer use direct and compiler-visible in C

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

static pthread_mutex_t retired_mutex = PTHREAD_MUTEX_INITIALIZER;

extern int lb_destroy_noise(int value);

int main(void) {
    // A complete ownership interval makes the static lifetime observable
    if (pthread_mutex_lock(&retired_mutex) != 0) return EXIT_FAILURE;
    if (pthread_mutex_unlock(&retired_mutex) != 0) return EXIT_FAILURE;
    if (pthread_mutex_destroy(&retired_mutex) != 0) return EXIT_FAILURE;

    // The foreign call makes the lifecycle break non-adjacent in source and time
    const int token = lb_destroy_noise(37);
    if (token != 116) return EXIT_FAILURE;

    // INTENTIONAL UB: retired_mutex no longer denotes an initialized mutex
    const int status = pthread_mutex_lock(&retired_mutex);
    printf("post-destroy=%d\n", status);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Produces deterministic work without receiving the mutex address
#[unsafe(no_mangle)]
pub extern "C" fn lb_destroy_noise(value: i32) -> i32 {
    value.wrapping_mul(3).wrapping_add(5)
}
*/
