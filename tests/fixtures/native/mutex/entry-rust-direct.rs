// C initializes and owns one ERRORCHECK mutex used directly by a Rust worker
// Both paths join the worker before C destroys the mutex

use core::ffi::{c_int, c_void};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

unsafe extern "C" {
    fn fixture_prepare() -> *mut c_void;
    fn fixture_release(mutex: *mut c_void) -> c_int;
    fn fixture_destroy(mutex: *mut c_void) -> c_int;
    fn fixture_permission_error() -> c_int;
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
}

fn main() {
    let control = match std::env::var("WL_CONTROL").as_deref() {
        Ok("0") => false,
        Ok("1") => true,
        _ => panic!("WL_CONTROL must be 0 or 1"),
    };
    // SAFETY: C returns storage that stays initialized until fixture_destroy
    let mutex = unsafe { fixture_prepare() };
    assert!(!mutex.is_null(), "mutex preparation failed");
    if control {
        // SAFETY: This thread owns the mutex after fixture_prepare succeeds
        assert_eq!(unsafe { fixture_release(mutex) }, 0);
    }
    let shared = AtomicPtr::new(mutex);
    let result = thread::scope(|scope| {
        scope
            .spawn(|| {
                let mutex = shared.load(Ordering::Relaxed);
                if control {
                    // SAFETY: C released the live mutex before this worker started
                    assert_eq!(unsafe { pthread_mutex_lock(mutex) }, 0);
                }
                // SAFETY: ERRORCHECK returns EPERM for a non-owner without changing ownership
                unsafe { pthread_mutex_unlock(mutex) }
            })
            .join()
            .expect("worker must finish")
    });
    // SAFETY: This helper only returns the platform EPERM value
    let expected = if control {
        0
    } else {
        unsafe { fixture_permission_error() }
    };
    assert_eq!(result, expected, "unexpected unlock result");
    if !control {
        // SAFETY: The rejected worker operation left ownership with this thread
        assert_eq!(unsafe { fixture_release(mutex) }, 0);
    }
    // SAFETY: Both paths released the mutex and joined the only worker
    assert_eq!(unsafe { fixture_destroy(mutex) }, 0);
    println!("control={} result={result}", i32::from(control));
}

/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>
#include <stddef.h>

static pthread_mutex_t mutex;

void *fixture_prepare(void) {
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0) return NULL;
    if (pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK) != 0) return NULL;
    if (pthread_mutex_init(&mutex, &attr) != 0) return NULL;
    if (pthread_mutexattr_destroy(&attr) != 0) return NULL;
    if (pthread_mutex_lock(&mutex) != 0) return NULL;
    return &mutex;
}

int fixture_release(void *value) { return pthread_mutex_unlock(value); }
int fixture_destroy(void *value) { return pthread_mutex_destroy(value); }
int fixture_permission_error(void) { return EPERM; }
*/
