//! Rust retains ownership while C borrows two bytes and calls Rust for their sum

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn inspect(base: *const u8) -> u32;
}

/// # Safety
/// Both bytes must remain live and initialized throughout the call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sum_bytes(base: *const u8) -> u32 {
    // SAFETY: the caller borrows the original two-byte buffer
    unsafe { u32::from(base.read()) + u32::from(base.add(1).read()) }
}

fn main() {
    // SAFETY: C only borrows the initialized buffer until inspect returns
    unsafe {
        let buffer = malloc(2).cast::<u8>();
        assert!(!buffer.is_null());
        buffer.write(3);
        buffer.add(1).write(19);
        let value = inspect(buffer);
        free(buffer.cast());
        assert_eq!(value, 41);
    }
}

// C code
/*
#include <stdint.h>

extern uint32_t sum_bytes(const uint8_t *base);

uint32_t inspect(const uint8_t *base) {
    uint32_t total = sum_bytes(base);
    return total + base[1];
}
*/
