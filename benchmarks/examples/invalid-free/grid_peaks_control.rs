//! The editor borrows the middle row while the owner retains the entire grid

use std::ffi::c_void;

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn peaks(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 7, 2, 4, 4, 1, 6, 0];
    let expected: [u8; 8] = [0, 1, 0, 0, 0, 0, 1, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let grid = calloc(3, 8).cast::<u8>();
        assert!(!grid.is_null());
        let row = grid.add(8);
        input.as_ptr().copy_to_nonoverlapping(row, 8);
        peaks(row);
        assert_eq!(row.cast::<[u8; 8]>().read(), expected);
        assert_eq!(grid.add(8 - 1).read(), 0);
        assert_eq!(grid.add(2 * 8).read(), 0);
        free(grid.cast());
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
