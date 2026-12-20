//! Rust balances two levels of ownership on one C recursive mutex

unsafe extern "C" {
    fn initialize_recursive() -> i32;
    fn acquire_level() -> i32;
    fn release_level() -> i32;
    fn destroy_recursive() -> i32;
}

fn main() {
    // SAFETY: the same thread acquires and releases every level before destruction
    const DEPTH: usize = 2;
    unsafe {
        assert_eq!(initialize_recursive(), 0);
        for _ in 0..DEPTH {
            assert_eq!(acquire_level(), 0);
        }
        for _ in 0..DEPTH {
            assert_eq!(release_level(), 0);
        }
        assert_eq!(destroy_recursive(), 0);
    }
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <pthread.h>

// Static storage keeps the full mutex lifetime private to this C unit
static pthread_mutex_t recursive_mutex;

int initialize_recursive(void) {
    pthread_mutexattr_t attributes;

    // Recursive mode is selected before the mutex storage is initialized
    if (pthread_mutexattr_init(&attributes) != 0) return 1;
    if (pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_RECURSIVE) != 0) return 2;
    if (pthread_mutex_init(&recursive_mutex, &attributes) != 0) return 3;
    if (pthread_mutexattr_destroy(&attributes) != 0) return 4;

    return 0;
}

int acquire_level(void) {
    return pthread_mutex_lock(&recursive_mutex);
}

int release_level(void) {
    return pthread_mutex_unlock(&recursive_mutex);
}

int destroy_recursive(void) {
    return pthread_mutex_destroy(&recursive_mutex);
}
*/
