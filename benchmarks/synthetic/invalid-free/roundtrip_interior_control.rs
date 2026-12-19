//! C passes the second byte back to Rust, which recovers the allocation base before release

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn take_field(base: *mut u8) -> u32;
}

/// # Safety
/// The caller transfers ownership through a pointer one byte into a live libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn release_field(field: *mut u8) {
    // SAFETY: subtracting the known offset recovers the original allocation base
    unsafe { free(field.sub(1).cast()) };
}

fn main() {
    // SAFETY: C consumes the initialized buffer and returns the field by value
    unsafe {
        let buffer = malloc(2).cast::<u8>();
        assert!(!buffer.is_null());
        buffer.write(3);
        buffer.add(1).write(19);
        assert_eq!(take_field(buffer), 19);
    }
}

// C code
/*
#include <stdint.h>

extern void release_field(uint8_t *field);

uint32_t take_field(uint8_t *base) {
    uint32_t value = base[1];
    release_field(base + 1);
    return value;
}
*/
