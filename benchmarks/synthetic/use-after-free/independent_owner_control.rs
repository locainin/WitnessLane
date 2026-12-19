//! Release an unrelated allocation before borrowing the survivor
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
        let other = malloc(8);
        if other.is_null() {
            free(base.cast());
            std::process::exit(2);
        }
        base.write(37);
        free(other);
        let result = inspect(base);
        free(base.cast());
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
