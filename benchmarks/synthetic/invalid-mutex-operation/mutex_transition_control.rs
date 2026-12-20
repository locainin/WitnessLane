//! Tests a busy trylock before reusing mutex storage for a new lifetime
//! Expects both lifetimes to finish without an invalid-operation finding

#[cfg(not(all(
    target_os = "linux",
    target_env = "gnu",
    target_arch = "x86_64",
    target_pointer_width = "64"
)))]
compile_error!("this fixture requires the x86_64 Linux glibc ABI");

use core::ffi::{c_int, c_void};
use std::mem::MaybeUninit;
use std::ptr;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

// EBUSY belongs to the selected x86_64 glibc ABI
const EBUSY: c_int = 16;

// This layout reserves aligned storage for glibc's opaque mutex
#[repr(C, align(8))]
struct NativeMutex {
    _bytes: [u8; 40],
}

unsafe extern "C" {
    fn pthread_mutex_init(mutex: *mut NativeMutex, attr: *const c_void) -> c_int;
    fn pthread_mutex_lock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut NativeMutex) -> c_int;
    fn lb_mutex_transition(mutex: *mut c_void) -> c_int;
}

fn main() {
    let mut mutex = MaybeUninit::<NativeMutex>::uninit();
    let mutex_pointer = mutex.as_mut_ptr();

    // SAFETY: aligned mutex storage remains in place until both lifetimes end
    unsafe {
        assert_eq!(pthread_mutex_init(mutex_pointer, ptr::null()), 0);
        assert_eq!(pthread_mutex_lock(mutex_pointer), 0);
    }

    // The scoped worker can borrow the address only until its join
    let shared = AtomicPtr::new(mutex_pointer);
    let status = thread::scope(|scope| {
        scope
            .spawn(|| {
                // SAFETY: main keeps the initialized mutex live and locked
                unsafe { lb_mutex_transition(shared.load(Ordering::Relaxed).cast()) }
            })
            .join()
            .expect("trylock worker must finish")
    });
    assert_eq!(status, EBUSY);

    // SAFETY: the worker joined and neither lifetime overlaps destruction
    unsafe {
        assert_eq!(pthread_mutex_unlock(mutex_pointer), 0);
        assert_eq!(pthread_mutex_destroy(mutex_pointer), 0);

        // Reinitialization starts a new lifetime at the same address
        assert_eq!(pthread_mutex_init(mutex_pointer, ptr::null()), 0);
        assert_eq!(pthread_mutex_lock(mutex_pointer), 0);
        assert_eq!(pthread_mutex_unlock(mutex_pointer), 0);
        assert_eq!(pthread_mutex_destroy(mutex_pointer), 0);
    }
    println!("busy={status}");
}

// C code
/*
#include <pthread.h>

int lb_mutex_transition(void *mutex) {
    // The owner keeps the mutex locked so trylock returns EBUSY
    return pthread_mutex_trylock((pthread_mutex_t *)mutex);
}
*/
