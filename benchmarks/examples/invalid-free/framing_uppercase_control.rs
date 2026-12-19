//! The encoder returns an end cursor and the writer releases the original starting address

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn encode(base: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 6] = [97, 98, 47, 88, 55, 122];
    let expected: [u8; 6] = [65, 66, 47, 88, 55, 90];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let chunk = malloc(6 + 1).cast::<u8>();
        assert!(!chunk.is_null());
        input.as_ptr().copy_to_nonoverlapping(chunk, 6);
        let end = encode(chunk);
        assert_eq!(end, chunk.add(6));
        end.write(0);
        assert_eq!(chunk.cast::<[u8; 6]>().read(), expected);
        free(chunk.cast());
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

uint8_t *encode(uint8_t *base) {
    uppercase(base);
    return base + 6;
}
*/
