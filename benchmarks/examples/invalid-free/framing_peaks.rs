//! The writer passes the returned terminator cursor to the allocator

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn encode(base: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 8] = [1, 7, 2, 4, 4, 1, 6, 0];
    let expected: [u8; 8] = [0, 1, 0, 0, 0, 0, 1, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let chunk = malloc(8 + 1).cast::<u8>();
        assert!(!chunk.is_null());
        input.as_ptr().copy_to_nonoverlapping(chunk, 8);
        let end = encode(chunk);
        assert_eq!(end, chunk.add(8));
        end.write(0);
        assert_eq!(chunk.cast::<[u8; 8]>().read(), expected);
        // INTENTIONAL UB: the final byte is inside the chunk and is not its base
        free(end.cast());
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

uint8_t *encode(uint8_t *base) {
    peaks(base);
    return base + 8;
}
*/
