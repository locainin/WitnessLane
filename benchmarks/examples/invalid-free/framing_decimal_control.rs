//! The encoder returns an end cursor and the writer releases the original starting address

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn encode(base: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 6] = [21, 66, 144, 0, 0, 0];
    let expected: [u8; 6] = [1, 5, 4, 2, 9, 0];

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

void decimal(uint8_t *data) {
    // Unpack the decimal nibbles of each packed price into separate digits
    for (size_t i = 6 / 2; i > 0; --i) {
        uint8_t pair = data[i - 1];
        data[2 * i - 2] = pair >> 4;
        data[2 * i - 1] = pair & 15;
    }
}

uint8_t *encode(uint8_t *base) {
    decimal(base);
    return base + 6;
}
*/
