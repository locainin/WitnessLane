//! C borrows an inline scratchpad or returns an owned buffer for larger requests

use std::ffi::c_void;

unsafe extern "C" {
    fn scratch(local: *mut u8, capacity: usize, len: usize) -> *mut u8;
    fn free(base: *mut c_void);
}

fn main() {
    let mut local = [0_u8; 6];
    let inline = local.as_mut_ptr();
    for len in [9, 3] {
        // SAFETY: the stack array remains live throughout both requests
        unsafe {
            let buffer = scratch(inline, local.len(), len);
            assert!(!buffer.is_null());
            assert_eq!(buffer == inline, len <= local.len());
            assert_eq!(buffer.add(len - 1).read(), 27);

            // C transfers a libc allocation only when the scratchpad is too small
            if buffer != inline {
                free(buffer.cast());
            }
        }
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint8_t *scratch(uint8_t *local, size_t capacity, size_t len) {
    uint8_t *buffer = len <= capacity ? local : malloc(len);
    if (buffer) buffer[len - 1] = 27;
    return buffer;
}
*/
