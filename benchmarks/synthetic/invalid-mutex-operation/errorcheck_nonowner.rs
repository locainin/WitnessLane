//! Holds an error-checking mutex on the Rust main thread
//! Calls a C unlock attempt from a scoped Rust worker
//! Uses the defined EPERM rejection as the invalid-operation oracle

#[cfg(not(all(
    target_os = "linux",
    target_env = "gnu",
    target_arch = "x86_64",
    target_pointer_width = "64"
)))]
compile_error!("this fixture requires the x86_64 Linux glibc ABI");

use core::ffi::{c_int, c_void};
use std::mem::MaybeUninit;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::thread;

// These values are fixed by the selected x86_64 glibc target above
const PTHREAD_MUTEX_ERRORCHECK: c_int = 2;
const EPERM: c_int = 1;

// Glibc owns these ABI-sized bytes while each object is initialized
#[repr(C, align(8))]
struct NativeMutex {
    // The byte array supplies storage without constructing a Rust value
    _bytes: [u8; 40],
}

#[repr(C, align(4))]
struct NativeAttr {
    // Glibc initializes and destroys the opaque attribute contents
    _bytes: [u8; 4],
}

unsafe extern "C" {
    fn pthread_mutexattr_init(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutexattr_settype(attr: *mut NativeAttr, kind: c_int) -> c_int;
    fn pthread_mutexattr_destroy(attr: *mut NativeAttr) -> c_int;
    fn pthread_mutex_init(mutex: *mut NativeMutex, attr: *const NativeAttr) -> c_int;
    fn pthread_mutex_lock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_unlock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut NativeMutex) -> c_int;
    fn lb_nonowner_unlock(mutex: *mut c_void) -> c_int;
}

fn main() {
    let mut mutex = MaybeUninit::<NativeMutex>::uninit();
    let mut attributes = MaybeUninit::<NativeAttr>::uninit();
    let mutex_pointer = mutex.as_mut_ptr();
    let attr_pointer = attributes.as_mut_ptr();

    // SAFETY: both aligned storage regions remain live through cleanup
    unsafe {
        assert_eq!(pthread_mutexattr_init(attr_pointer), 0);
        assert_eq!(
            pthread_mutexattr_settype(attr_pointer, PTHREAD_MUTEX_ERRORCHECK),
            0
        );
        assert_eq!(pthread_mutex_init(mutex_pointer, attr_pointer), 0);
        assert_eq!(pthread_mutexattr_destroy(attr_pointer), 0);
        assert_eq!(pthread_mutex_lock(mutex_pointer), 0);
    }

    // AtomicPtr transports the address without claiming mutex ownership transfer
    let shared = AtomicPtr::new(mutex_pointer);
    let status = thread::scope(|scope| {
        // Scope guarantees the raw address cannot outlive either storage region
        scope
            .spawn(|| {
                // Relaxed ordering is enough because the pointer never changes
                let borrowed = shared.load(Ordering::Relaxed).cast::<c_void>();
                // SAFETY: the scoped borrow ends before mutex destruction
                unsafe { lb_nonowner_unlock(borrowed) }
            })
            .join()
            .expect("non-owner worker must finish")
    });
    assert_eq!(status, EPERM);

    // SAFETY: the rejected attempt preserved main-thread ownership
    unsafe {
        assert_eq!(pthread_mutex_unlock(mutex_pointer), 0);
        assert_eq!(pthread_mutex_destroy(mutex_pointer), 0);
    }
    println!("nonowner={status}");
}

// C code
/*
#define _XOPEN_SOURCE 700
#include <pthread.h>

int lb_nonowner_unlock(void *mutex) {
    // ERRORCHECK returns EPERM because this worker is not the owner
    return pthread_mutex_unlock((pthread_mutex_t *)mutex);
}
*/
