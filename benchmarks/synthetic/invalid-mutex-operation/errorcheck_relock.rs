//! Rejects an error-checking relock across the Rust to C boundary
//! Keeps the original ownership until the rejected call returns

#[cfg(not(all(
    target_os = "linux",
    target_env = "gnu",
    target_arch = "x86_64",
    target_pointer_width = "64"
)))]
compile_error!("this fixture requires the x86_64 Linux glibc ABI");

use core::ffi::{c_int, c_void};
use std::mem::MaybeUninit;

// These constants belong to the selected x86_64 glibc ABI
const PTHREAD_MUTEX_ERRORCHECK: c_int = 2;
const EDEADLK: c_int = 35;

// These layouts reserve aligned storage for glibc's opaque types
#[repr(C, align(8))]
struct NativeMutex {
    _bytes: [u8; 40],
}

#[repr(C, align(4))]
struct NativeAttr {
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
    fn lb_errorcheck_relock(mutex: *mut c_void) -> c_int;
}

fn main() {
    let mut mutex = MaybeUninit::<NativeMutex>::uninit();
    let mut attributes = MaybeUninit::<NativeAttr>::uninit();
    let mutex_pointer = mutex.as_mut_ptr();
    let attr_pointer = attributes.as_mut_ptr();

    // SAFETY: aligned storage remains in place through each initialized lifetime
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

    // SAFETY: this thread owns the live error-checking mutex during the call
    let status = unsafe { lb_errorcheck_relock(mutex_pointer.cast()) };
    assert_eq!(status, EDEADLK);

    // SAFETY: the rejected relock preserved ownership for this thread
    unsafe {
        assert_eq!(pthread_mutex_unlock(mutex_pointer), 0);
        assert_eq!(pthread_mutex_destroy(mutex_pointer), 0);
    }
    println!("relock={status}");
}

// C code
/*
#include <pthread.h>

int lb_errorcheck_relock(void *mutex) {
    // ERRORCHECK returns EDEADLK to the existing owner
    return pthread_mutex_lock((pthread_mutex_t *)mutex);
}
*/
