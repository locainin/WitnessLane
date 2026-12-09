// Rust holds the mutex while C attempts each operation
// C owns the native storage so Rust does not assume a pthread layout

use core::ffi::{c_int, c_void};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

unsafe extern "C" {
    fn fixture_new(slot: c_int, recursive: c_int) -> *mut c_void;
    fn fixture_deadlock_error() -> c_int;
    fn fixture_permission_error() -> c_int;
    fn fixture_busy_error() -> c_int;
    fn c_attempt(mutex: *mut c_void, relock: c_int, control: c_int) -> c_int;
    fn c_probe(mutex: *mut c_void, busy: *mut c_void, control: c_int, status: *mut c_int) -> c_int;
    fn pthread_mutex_lock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut c_void) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut c_void) -> c_int;
}

fn require(operation: &str, result: c_int) {
    assert_eq!(result, 0, "{operation} returned {result}");
}

/// # Safety
/// The caller must retain the initialized mutex until this callback returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_bridge(mutex: *mut c_void, control: c_int) -> c_int {
    // SAFETY: C retains the initialized mutex throughout this callback
    unsafe { c_attempt(mutex, 0, control) }
}

fn run_generations(control: bool) {
    let mut results = [0; 2];
    for (generation, result) in results.iter_mut().enumerate() {
        // SAFETY: The prior lifetime is destroyed before this storage is reused
        let mutex = unsafe { fixture_new(0, 0) };
        assert!(!mutex.is_null(), "mutex initialization failed");
        // SAFETY: This initialized mutex remains live through the worker join
        unsafe {
            require("generation lock", pthread_mutex_lock(mutex));
            if control || generation == 1 {
                require(
                    "generation unlock before worker",
                    pthread_mutex_unlock(mutex),
                );
            }
        }
        let shared = AtomicPtr::new(mutex);
        *result = thread::scope(|scope| {
            scope
                .spawn(|| {
                    // SAFETY: The initialized mutex outlives this scoped worker
                    unsafe { c_attempt(shared.load(Ordering::Relaxed), 0, i32::from(control)) }
                })
                .join()
                .expect("generation worker must finish")
        });
        // SAFETY: This helper returns the platform errno constant
        let expected = if control {
            0
        } else {
            unsafe { fixture_permission_error() }
        };
        assert_eq!(
            *result, expected,
            "unexpected generation {generation} result"
        );
        // SAFETY: Failed foreign release retains ownership and the worker has joined
        unsafe {
            if !control && generation == 0 {
                require("generation owner cleanup", pthread_mutex_unlock(mutex));
            }
            require("generation destroy", pthread_mutex_destroy(mutex));
        }
    }
    println!(
        "scenario=generations control={} result={},{}",
        i32::from(control),
        results[0],
        results[1]
    );
}

fn run_noise(control: bool) {
    // SAFETY: Both slots are fresh and remain live until the worker joins
    let (mutex, busy) = unsafe { (fixture_new(0, 0), fixture_new(1, 0)) };
    assert!(
        !mutex.is_null() && !busy.is_null(),
        "mutex initialization failed"
    );
    // SAFETY: The initialized mutexes stay live and this thread owns both locks
    unsafe {
        require("primary lock", pthread_mutex_lock(mutex));
        require("busy lock", pthread_mutex_lock(busy));
        if control {
            require("primary control unlock", pthread_mutex_unlock(mutex));
        }
    }
    let shared = AtomicPtr::new(mutex);
    let shared_busy = AtomicPtr::new(busy);
    let (result, busy_result) = thread::scope(|scope| {
        scope
            .spawn(|| {
                let mut busy_result = -1;
                // SAFETY: Both mutexes and the result slot outlive the nested callback
                let result = unsafe {
                    c_probe(
                        shared.load(Ordering::Relaxed),
                        shared_busy.load(Ordering::Relaxed),
                        i32::from(control),
                        &mut busy_result,
                    )
                };
                (result, busy_result)
            })
            .join()
            .expect("noise worker must finish")
    });
    // SAFETY: These helpers return platform errno constants
    let (expected, busy_expected) = unsafe {
        (
            if control {
                0
            } else {
                fixture_permission_error()
            },
            fixture_busy_error(),
        )
    };
    assert_eq!(result, expected, "unexpected primary unlock result");
    assert_eq!(busy_result, busy_expected, "unexpected trylock result");
    // SAFETY: The worker has joined and failed operations retain the original owners
    unsafe {
        if !control {
            require("primary owner cleanup", pthread_mutex_unlock(mutex));
        }
        require("busy owner cleanup", pthread_mutex_unlock(busy));
        require("primary destroy", pthread_mutex_destroy(mutex));
        require("busy destroy", pthread_mutex_destroy(busy));
    }
    println!(
        "scenario=noise control={} result={result} busy={busy_result}",
        i32::from(control)
    );
}

fn main() {
    let name = std::env::var("WL_SCENARIO").expect("WL_SCENARIO must name a mutex case");
    assert!(
        [
            "relock",
            "foreign",
            "released",
            "recursive",
            "generations",
            "noise"
        ]
        .contains(&name.as_str()),
        "invalid case {name}"
    );
    let control = match std::env::var("WL_CONTROL").as_deref() {
        Ok("0") => false,
        Ok("1") => true,
        _ => panic!("WL_CONTROL must be 0 or 1"),
    };
    if name == "generations" {
        return run_generations(control);
    }
    if name == "noise" {
        return run_noise(control);
    }
    let recursive = name == "recursive";
    // SAFETY: The C helper initializes its static mutex before returning it
    let mutex = unsafe { fixture_new(0, i32::from(recursive)) };
    assert!(!mutex.is_null(), "mutex initialization failed");
    // SAFETY: The mutex remains initialized and live until all work has joined
    unsafe {
        require("lock", pthread_mutex_lock(mutex));
        if recursive {
            require("recursive lock", pthread_mutex_lock(mutex));
        }
        if control || name == "released" {
            require("unlock before attempt", pthread_mutex_unlock(mutex));
            if recursive {
                require(
                    "recursive unlock before attempt",
                    pthread_mutex_unlock(mutex),
                );
            }
        }
    }

    let result = if name == "foreign" || recursive {
        // Only the pointer is shared and the worker joins before destruction
        let shared = AtomicPtr::new(mutex);
        thread::scope(|scope| {
            scope
                .spawn(|| {
                    // SAFETY: The initialized mutex outlives this scoped worker
                    unsafe { c_attempt(shared.load(Ordering::Relaxed), 0, i32::from(control)) }
                })
                .join()
                .expect("mutex worker must finish")
        })
    } else {
        // SAFETY: The initialized mutex remains live during the call
        unsafe { c_attempt(mutex, i32::from(name == "relock"), i32::from(control)) }
    };
    // SAFETY: These C helpers return platform errno constants
    let expected = if control {
        0
    } else if name == "relock" {
        unsafe { fixture_deadlock_error() }
    } else {
        unsafe { fixture_permission_error() }
    };
    assert_eq!(result, expected, "unexpected {name} result");

    // SAFETY: Failed calls retain ownership and every worker has joined
    unsafe {
        if !control && name != "released" {
            require("unlock after attempt", pthread_mutex_unlock(mutex));
            if recursive {
                require(
                    "recursive unlock after attempt",
                    pthread_mutex_unlock(mutex),
                );
            }
        }
        require("destroy", pthread_mutex_destroy(mutex));
    }
    println!(
        "scenario={name} control={} result={result}",
        i32::from(control)
    );
}

/*
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <pthread.h>

static pthread_mutex_t mutex[2];

void *fixture_new(int slot, int recursive) {
    if (slot < 0 || slot > 1) return 0;
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0) return 0;
    if (pthread_mutexattr_settype(&attr, recursive ? PTHREAD_MUTEX_RECURSIVE : PTHREAD_MUTEX_ERRORCHECK) != 0) return 0;
    if (pthread_mutex_init(&mutex[slot], &attr) != 0) return 0;
    if (pthread_mutexattr_destroy(&attr) != 0) return 0;
    return &mutex[slot];
}

int fixture_deadlock_error(void) { return EDEADLK; }
int fixture_permission_error(void) { return EPERM; }
int fixture_busy_error(void) { return EBUSY; }
extern int rust_bridge(void *mutex, int control);

int c_attempt(void *value, int relock, int control) {
    pthread_mutex_t *lock = value;
    if (!lock) return -1;
    if (relock) {
        int result = pthread_mutex_lock(lock);
        if (result == 0 && pthread_mutex_unlock(lock) != 0) return -2;
        return result;
    }
    // Controls acquire ownership before the release
    if (control && pthread_mutex_lock(lock) != 0) return -3;
    return pthread_mutex_unlock(lock);
}

int c_probe(void *value, void *other, int control, int *busy_result) {
    if (!value || !other || !busy_result) return -1;
    *busy_result = pthread_mutex_trylock(other);
    if (*busy_result == 0) {
        if (pthread_mutex_unlock(other) != 0) return -2;
        return -4;
    }
    // The callback returns through Rust before reaching the primary operation
    return rust_bridge(value, control);
}
*/
