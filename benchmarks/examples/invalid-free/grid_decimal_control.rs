//! The editor borrows the middle row while the owner retains the entire grid

use std::ffi::c_void;

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn decimal(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [21, 66, 144, 0, 0, 0];
    let expected: [u8; 6] = [1, 5, 4, 2, 9, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let grid = calloc(3, 6).cast::<u8>();
        assert!(!grid.is_null());
        let row = grid.add(6);
        input.as_ptr().copy_to_nonoverlapping(row, 6);
        decimal(row);
        assert_eq!(row.cast::<[u8; 6]>().read(), expected);
        assert_eq!(grid.add(6 - 1).read(), 0);
        assert_eq!(grid.add(2 * 6).read(), 0);
        free(grid.cast());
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
