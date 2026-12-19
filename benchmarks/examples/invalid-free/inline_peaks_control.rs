//! A scratch buffer owns storage only when the requested record exceeds inline capacity

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn peaks(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 7, 2, 4, 4, 1, 6, 0];
    let expected: [u8; 8] = [0, 1, 0, 0, 0, 0, 1, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut local = [0u8; 8];
        for capacity in [8 - 1, 8] {
            let inline = local.as_mut_ptr();
            let buffer = if capacity < 8 {
                malloc(8).cast::<u8>()
            } else {
                inline
            };
            assert!(!buffer.is_null());
            input.as_ptr().copy_to_nonoverlapping(buffer, 8);
            peaks(buffer);
            assert_eq!(buffer.cast::<[u8; 8]>().read(), expected);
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

void peaks(uint8_t *data) {
    // Mark strict local maxima, excluding the endpoints
    uint8_t previous = data[0];
    data[0] = 0;
    for (size_t i = 1; i < 8 - 1; ++i) {
        uint8_t current = data[i];
        data[i] = current > previous && current > data[i + 1];
        previous = current;
    }
    data[8 - 1] = 0;
}
*/
