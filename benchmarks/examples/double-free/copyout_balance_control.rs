//! The consumer copies out the result before destroying the transferred record

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn consume(record: *mut u8, output: *mut u8);
}

fn main() {
    let input: [u8; 5] = [7, 11, 5, 0, 4];
    let expected: [u8; 5] = [7, 18, 23, 23, 27];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        let record = malloc(5).cast::<u8>();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 5);
        let mut output = [0u8; 5];
        consume(record, output.as_mut_ptr());
        assert_eq!(output, expected);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void balance(uint8_t *data) {
    // Apply deposits in order to obtain running account balances
    for (size_t i = 1; i < 5; ++i)
        data[i] += data[i - 1];
}

void consume(uint8_t *record, uint8_t *output) {
    balance(record);
    memcpy(output, record, 5);
    free(record);
}
*/
