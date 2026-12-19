//! A scratch buffer owns storage only when the requested record exceeds inline capacity

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn uppercase(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [97, 98, 47, 88, 55, 122];
    let expected: [u8; 6] = [65, 66, 47, 88, 55, 90];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut local = [0u8; 6];
        for capacity in [6 - 1, 6] {
            let inline = local.as_mut_ptr();
            let buffer = if capacity < 6 {
                malloc(6).cast::<u8>()
            } else {
                inline
            };
            assert!(!buffer.is_null());
            input.as_ptr().copy_to_nonoverlapping(buffer, 6);
            uppercase(buffer);
            assert_eq!(buffer.cast::<[u8; 6]>().read(), expected);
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
#include <string.h>

void uppercase(uint8_t *data) {
    // Normalize lowercase letters while preserving digits and separators
    for (size_t i = 0; i < 6; ++i)
        if (data[i] >= 'a' && data[i] <= 'z') data[i] -= 'a' - 'A';
}
*/
