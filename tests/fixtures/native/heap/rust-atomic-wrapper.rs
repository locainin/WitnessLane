use core::ffi::c_void;
use core::sync::atomic::{AtomicU64, Ordering};

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
}

fn main() {
    // SAFETY: zero is a valid value and glibc provides the required alignment
    unsafe {
        let pointer = calloc(1, size_of::<AtomicU64>()).cast::<AtomicU64>();
        if pointer as usize == 0 {
            std::process::exit(2);
        }
        (*pointer).store(41, Ordering::Relaxed);
        let observed = (*pointer).load(Ordering::Relaxed);
        free(pointer.cast());
        assert_eq!(observed, 41);
    }
}
