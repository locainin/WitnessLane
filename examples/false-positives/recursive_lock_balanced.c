// Acquires one private recursive mutex to depth two
// Runs foreign arithmetic while both ownership levels remain held
// Balances both releases before destroying the mutex

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

// Static storage gives the observer one closed mutex lifetime
static pthread_mutex_t recursive_mutex;

extern int lb_recursive_noise(int depth);

static void require_success(int status) {
    if (status != 0) abort();
}

int main(void) {
    pthread_mutexattr_t attributes;

    // Recursive mode permits a second acquisition by the current owner
    require_success(pthread_mutexattr_init(&attributes));
    require_success(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_RECURSIVE));
    require_success(pthread_mutex_init(&recursive_mutex, &attributes));
    require_success(pthread_mutexattr_destroy(&attributes));

    // Both requests target the same lock instance and thread
    require_success(pthread_mutex_lock(&recursive_mutex));
    require_success(pthread_mutex_lock(&recursive_mutex));

    // The foreign call does not receive or escape the mutex pointer
    const int token = lb_recursive_noise(2);
    if (token != 19) abort();

    // Two releases unwind the recorded ownership depth before destruction
    require_success(pthread_mutex_unlock(&recursive_mutex));
    require_success(pthread_mutex_unlock(&recursive_mutex));
    require_success(pthread_mutex_destroy(&recursive_mutex));
    printf("recursive=%d\n", token);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Confirms the nested depth without touching mutex storage
#[unsafe(no_mangle)]
pub extern "C" fn lb_recursive_noise(depth: i32) -> i32 {
    depth.wrapping_mul(7).wrapping_add(5)
}
*/
