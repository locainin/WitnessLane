//! The consumer copies out the result before destroying the transferred record

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn consume(record: *mut u8, output: *mut u8);
}

fn main() {
    let input: [u8; 6] = [65, 0, 125, 0, 59, 0];
    let expected: [u8; 6] = [1, 5, 2, 5, 0, 59];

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

void units(uint8_t *data) {
    // Split a duration in seconds into minutes and seconds per record
    for (size_t i = 0; i < 6; i += 2) {
        data[i + 1] = data[i] % 60;
        data[i] /= 60;
    }
}

void consume(uint8_t *record, uint8_t *output) {
    units(record);
    memcpy(output, record, 6);
    free(record);
}
*/
