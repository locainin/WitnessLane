//! The parser saves an offset across growth and rebuilds its view from the returned base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn realloc(base: *mut c_void, size: usize) -> *mut c_void;
    fn whitespace(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [65, 32, 32, 66, 32, 32, 32, 67];
    let expected: [u8; 8] = [65, 32, 66, 32, 67, 0, 0, 0];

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
        whitespace(grown.add(offset));
        assert_eq!(grown.add(offset).cast::<[u8; 8]>().read(), expected);
        free(grown.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void whitespace(uint8_t *data) {
    // Collapse adjacent spaces and clear the unused tail
    size_t used = 0;
    for (size_t i = 0; i < 8; ++i) {
        if (data[i] != ' ' || !used || data[used - 1] != ' ') data[used++] = data[i];
    }
    memset(data + used, 0, 8 - used);
}
*/
