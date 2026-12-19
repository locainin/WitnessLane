//! The parser saves an offset across growth and rebuilds its view from the returned base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn realloc(base: *mut c_void, size: usize) -> *mut c_void;
    fn delta(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [4, 6, 6, 10, 19, 22];
    let expected: [u8; 6] = [4, 2, 0, 4, 9, 3];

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
        delta(grown.add(offset));
        assert_eq!(grown.add(offset).cast::<[u8; 6]>().read(), expected);
        free(grown.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void delta(uint8_t *data) {
    // Convert cumulative meter readings to increments, keeping the initial reading
    for (size_t i = 6 - 1; i > 0; --i)
        data[i] -= data[i - 1];
}
*/
