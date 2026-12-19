//! The consumer copies out the result before destroying the transferred record

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn consume(record: *mut u8, output: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 0, 16, 13, 19, 80];
    let expected: [u8; 6] = [14, 0, 0, 0, 3, 64];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let record = malloc(6).cast::<u8>();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 6);
        let mut output = [0u8; 6];
        consume(record, output.as_mut_ptr());
        assert_eq!(output, expected);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void trim(uint8_t *data) {
    // Subtract the black level from each intensity without underflow
    for (size_t i = 0; i < 6; ++i) {
        if (data[i] < 16)
            data[i] = 0;
        else
            data[i] -= 16;
    }
}

void consume(uint8_t *record, uint8_t *output) {
    trim(record);
    memcpy(output, record, 6);
    free(record);
}
*/
