//! The consumer copies out the result before destroying the transferred record

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn consume(record: *mut u8, output: *mut u8);
}

fn main() {
    let input: [u8; 6] = [80, 13, 32, 13, 77, 21];
    let expected: [u8; 6] = [13, 13, 21, 32, 77, 80];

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

void rank(uint8_t *data) {
    // Order finish times from fastest to slowest, retaining ties
    for (size_t i = 1; i < 6; ++i) {
        uint8_t next = data[i];
        size_t j = i;
        while (j > 0 && data[j - 1] > next) {
            data[j] = data[j - 1];
            --j;
        }
        data[j] = next;
    }
}

void consume(uint8_t *record, uint8_t *output) {
    rank(record);
    memcpy(output, record, 6);
    free(record);
}
*/
