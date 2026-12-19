// Orders C and Rust updates through one private pthread mutex
// The C host holds the mutex before the Rust worker starts

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 128 };

static pthread_mutex_t shared_mutex = PTHREAD_MUTEX_INITIALIZER;
static uint32_t shared_value;

extern void lb_mutex_ordered(uint32_t *value, void *mutex);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *rust_writer(void *unused) {
    (void)unused;

    // The Rust writer acquires the same mutex after the C phase
    lb_mutex_ordered(&shared_value, &shared_mutex);
    return NULL;
}

int main(void) {
    pthread_t worker;

    // Holding the lock across thread creation fixes the handoff direction
    require_success(pthread_mutex_lock(&shared_mutex));
    require_success(pthread_create(&worker, NULL, rust_writer, NULL));
    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        volatile uint32_t *value = &shared_value;
        *value = *value + 1U;
    }
    require_success(pthread_mutex_unlock(&shared_mutex));

    // The mutex orders the writes before this join waits for completion
    require_success(pthread_join(worker, NULL));
    require_success(pthread_mutex_destroy(&shared_mutex));
    printf("ordered=%u\n", shared_value);
    return shared_value == 2U * WRITE_ROUNDS ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
use std::ffi::{c_int, c_void};

const WRITE_ROUNDS: u32 = 128;

unsafe extern "C" {
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
}

/// Updates a scalar after taking the host's mutex
///
/// # Safety
/// `value` and `mutex` must remain live and refer to the host's guarded scalar
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_mutex_ordered(value: *mut u32, mutex: *mut c_void) {
    // SAFETY: the host passes an initialized mutex that remains live until join
    if unsafe { pthread_mutex_lock(mutex) } != 0 {
        std::process::abort();
    }
    for _ in 0..WRITE_ROUNDS {
        // SAFETY: both threads access the scalar only while holding this mutex
        let current = unsafe { value.read_volatile() };
        unsafe { value.write_volatile(current + 1) };
    }
    // SAFETY: this thread owns the mutex until the protected writes finish
    if unsafe { pthread_mutex_unlock(mutex) } != 0 {
        std::process::abort();
    }
}
*/
