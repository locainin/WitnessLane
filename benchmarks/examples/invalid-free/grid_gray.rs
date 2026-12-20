//! The grayscale editor releases the middle row as a standalone image

use std::ffi::c_void;

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gray(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 60, 90, 210, 120, 60];
    let expected: [u8; 6] = [60, 60, 60, 130, 130, 130];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let grid = calloc(3, 6).cast::<u8>();
        assert!(!grid.is_null());
        let row = grid.add(6);
        input.as_ptr().copy_to_nonoverlapping(row, 6);
        gray(row);
        assert_eq!(row.cast::<[u8; 6]>().read(), expected);
        assert_eq!(grid.add(6 - 1).read(), 0);
        assert_eq!(grid.add(2 * 6).read(), 0);
        // INTENTIONAL UB: the row belongs to a single three-row allocation
        free(row.cast());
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
