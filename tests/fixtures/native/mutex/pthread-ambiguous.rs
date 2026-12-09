// Exercises a function pointer with multiple possible native targets
// Also calls a local function with the pthread name
// Keeps owner cleanup valid in both branches

use std::ffi::c_int;
use std::mem::MaybeUninit;
use std::ptr;

#[repr(C, align(8))]
struct NativeMutex {
    _bytes: [u8; 40],
}

unsafe extern "C" {
    fn pthread_mutex_init(mutex: *mut NativeMutex, attributes: *const u8) -> c_int;
    fn pthread_mutex_lock(mutex: *mut NativeMutex) -> c_int;
    fn pthread_mutex_destroy(mutex: *mut NativeMutex) -> c_int;
    #[link_name = "pthread_mutex_unlock"]
    fn native_unlock(mutex: *mut NativeMutex) -> c_int;
}

fn pthread_mutex_unlock(value: c_int) -> c_int {
    value + 1
}

extern "C" fn no_unlock(_: *mut NativeMutex) -> c_int {
    0
}

fn main() {
    let mut storage = MaybeUninit::<NativeMutex>::uninit();
    let mutex = storage.as_mut_ptr();
    let alternate = std::env::var_os("WL_OTHER").is_some();
    let mut release: unsafe extern "C" fn(*mut NativeMutex) -> c_int = native_unlock;
    if alternate {
        release = no_unlock;
    }
    assert_eq!(pthread_mutex_unlock(8), 9); // LOCAL_CALL
    // SAFETY: the mutex is live and only main acquires or releases it
    unsafe {
        assert_eq!(pthread_mutex_init(mutex, ptr::null()), 0);
        assert_eq!(pthread_mutex_lock(mutex), 0);
        let result = release(mutex); // DYNAMIC_CALL
        assert_eq!(result, 0);
        if alternate {
            assert_eq!(native_unlock(mutex), 0);
        }
        assert_eq!(pthread_mutex_destroy(mutex), 0);
    }
}
