//! The encoder returns an end cursor and the writer releases the original starting address

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn encode(base: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 6] = [30, 60, 90, 210, 120, 60];
    let expected: [u8; 6] = [60, 60, 60, 130, 130, 130];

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

void gray(uint8_t *data) {
    // Replace each RGB pixel with its mean intensity in all channels
    for (size_t i = 0; i < 6; i += 3) {
        unsigned mean = (data[i] + data[i + 1] + data[i + 2]) / 3;
        memset(data + i, (int)mean, 3);
    }
}

uint8_t *encode(uint8_t *base) {
    gray(base);
    return base + 6;
}
*/
