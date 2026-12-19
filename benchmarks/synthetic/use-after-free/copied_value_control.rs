//! Retain only a scalar copy when the source allocation expires
//! Check the value so a missing peer call fails the control

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn inspect(value: *mut u8) -> i32;
}

fn main() {
    // SAFETY: each allocation is released once at its base and C borrows one live byte
    unsafe {
        let base = malloc(16).cast::<u8>();
        if base.is_null() {
            std::process::exit(2);
        }
        base.write(37);
        let mut copy = base.read();
        free(base.cast());
        let result = inspect(&raw mut copy);
        assert_eq!(result, 37);
    }
}

// C code
/*
#include <stdint.h>

int inspect(uint8_t *value) {
    return *(volatile uint8_t *)value;
}
*/
