//! C transfers a buffer back to Rust for release and clears the original owner slot

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn take_buffer(owner: *mut *mut u8) -> u32;
}

/// # Safety
/// The caller transfers sole ownership of a live libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn release_buffer(base: *mut u8) {
    // SAFETY: this is the original allocation base
    unsafe { free(base.cast()) };
}

fn main() {
    // SAFETY: the slot lives through the call and C clears it after the callback
    unsafe {
        let mut buffer = malloc(2).cast::<u8>();
        assert!(!buffer.is_null());
        buffer.write(3);
        buffer.add(1).write(19);
        let value = take_buffer(&raw mut buffer);
        assert!(buffer.is_null());
        assert_eq!(value, 19);
    }
}

// C code
/*
#include <stddef.h>
#include <stdint.h>

extern void release_buffer(uint8_t *base);

uint32_t take_buffer(uint8_t **owner) {
    uint32_t value = (*owner)[1];
    release_buffer(*owner);
    *owner = NULL;
    return value;
}
*/
