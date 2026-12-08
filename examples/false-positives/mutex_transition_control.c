// Tests a busy trylock before reusing mutex storage for a new lifetime
// Expects both lifetimes to finish without an invalid-operation finding

#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

// The same address holds both mutex lifetimes
static pthread_mutex_t transition_mutex;

extern int lb_mutex_transition(void *mutex);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *try_while_held(void *argument) {
    int *result = argument;

    // Main retains ownership until this foreign trylock has returned
    *result = lb_mutex_transition(&transition_mutex);
    return NULL;
}

int main(void) {
    pthread_t worker;
    int status = 0;

    // The first lifetime remains locked through the worker join
    require_success(pthread_mutex_init(&transition_mutex, NULL));
    require_success(pthread_mutex_lock(&transition_mutex));
    require_success(pthread_create(&worker, NULL, try_while_held, &status));
    require_success(pthread_join(worker, NULL));
    if (status != EBUSY) abort();
    require_success(pthread_mutex_unlock(&transition_mutex));
    require_success(pthread_mutex_destroy(&transition_mutex));

    // Reinitialization starts a distinct lifetime at the same address
    require_success(pthread_mutex_init(&transition_mutex, NULL));
    require_success(pthread_mutex_lock(&transition_mutex));
    require_success(pthread_mutex_unlock(&transition_mutex));
    require_success(pthread_mutex_destroy(&transition_mutex));
    printf("busy=%d\n", status);
    return EXIT_SUCCESS;
}

// Rust code
/*
use core::ffi::{c_int, c_void};

unsafe extern "C" {
    fn pthread_mutex_trylock(mutex: *mut c_void) -> c_int;
}

/// Tries the mutex once while the other thread owns it
///
/// # Safety
/// `mutex` must point to a live mutex held by another thread through this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_mutex_transition(mutex: *mut c_void) -> c_int {
    // SAFETY: the caller keeps the initialized mutex live until the worker joins
    unsafe { pthread_mutex_trylock(mutex) }
}
*/
