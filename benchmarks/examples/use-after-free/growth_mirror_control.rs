//! The parser saves an offset across growth and rebuilds its view from the returned base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn realloc(base: *mut c_void, size: usize) -> *mut c_void;
    fn mirror(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
    let expected: [u8; 8] = [4, 3, 2, 1, 8, 7, 6, 5];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let base = malloc(8 + 1).cast::<u8>();
        assert!(!base.is_null());
        base.write(1);
        input.as_ptr().copy_to_nonoverlapping(base.add(1), 8);
        let offset = usize::from(base.read());
        let grown = realloc(base.cast(), 8 + 8).cast::<u8>();
        if grown.is_null() {
            free(base.cast());
            panic!("growth failed");
        }
        mirror(grown.add(offset));
        assert_eq!(grown.add(offset).cast::<[u8; 8]>().read(), expected);
        free(grown.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void mirror(uint8_t *data) {
    // Mirror a grid of pixels within each scanline
    for (size_t row = 0; row < 8; row += 4) {
        for (size_t x = 0; x < 2; ++x) {
            uint8_t tmp = data[row + x];
            data[row + x] = data[row + 3 - x];
            data[row + 3 - x] = tmp;
        }
    }
}
*/
