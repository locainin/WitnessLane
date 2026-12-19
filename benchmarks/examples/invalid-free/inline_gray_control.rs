//! A scratch buffer owns storage only when the requested record exceeds inline capacity

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gray(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 60, 90, 210, 120, 60];
    let expected: [u8; 6] = [60, 60, 60, 130, 130, 130];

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
            gray(buffer);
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

void gray(uint8_t *data) {
    // Replace each RGB pixel with its mean intensity in all channels
    for (size_t i = 0; i < 6; i += 3) {
        unsigned mean = (data[i] + data[i + 1] + data[i + 2]) / 3;
        memset(data + i, (int)mean, 3);
    }
}
*/
