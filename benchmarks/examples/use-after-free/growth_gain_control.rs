//! The parser saves an offset across growth and rebuilds its view from the returned base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn realloc(base: *mut c_void, size: usize) -> *mut c_void;
    fn gain(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 3, 127, 128, 177, 250];
    let expected: [u8; 6] = [0, 6, 254, 255, 255, 255];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let base = malloc(6 + 1).cast::<u8>();
        assert!(!base.is_null());
        base.write(1);
        input.as_ptr().copy_to_nonoverlapping(base.add(1), 6);
        let offset = usize::from(base.read());
        let grown = realloc(base.cast(), 6 + 8).cast::<u8>();
        if grown.is_null() {
            free(base.cast());
            panic!("growth failed");
        }
        gain(grown.add(offset));
        assert_eq!(grown.add(offset).cast::<[u8; 6]>().read(), expected);
        free(grown.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gain(uint8_t *data) {
    // Double sample amplitude with saturation at the byte limit
    for (size_t i = 0; i < 6; ++i)
        data[i] = data[i] > 127 ? 255 : data[i] * 2;
}
*/
