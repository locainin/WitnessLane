//! A scratch buffer owns storage only when the requested record exceeds inline capacity

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn decimal(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [21, 66, 144, 0, 0, 0];
    let expected: [u8; 6] = [1, 5, 4, 2, 9, 0];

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
            decimal(buffer);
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

void decimal(uint8_t *data) {
    // Unpack the decimal nibbles of each packed price into separate digits
    for (size_t i = 6 / 2; i > 0; --i) {
        uint8_t pair = data[i - 1];
        data[2 * i - 2] = pair >> 4;
        data[2 * i - 1] = pair & 15;
    }
}
*/
