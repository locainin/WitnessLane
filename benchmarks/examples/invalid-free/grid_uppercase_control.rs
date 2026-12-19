//! The editor borrows the middle row while the owner retains the entire grid

use std::ffi::c_void;

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn uppercase(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [97, 98, 47, 88, 55, 122];
    let expected: [u8; 6] = [65, 66, 47, 88, 55, 90];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let grid = calloc(3, 6).cast::<u8>();
        assert!(!grid.is_null());
        let row = grid.add(6);
        input.as_ptr().copy_to_nonoverlapping(row, 6);
        uppercase(row);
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

void uppercase(uint8_t *data) {
    // Normalize lowercase letters while preserving digits and separators
    for (size_t i = 0; i < 6; ++i)
        if (data[i] >= 'a' && data[i] <= 'z') data[i] -= 'a' - 'A';
}
*/
