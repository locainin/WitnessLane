//! A checksum step still uses the last fragment after assembling the matrix

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn transpose(base: *mut u8);
}

fn main() {
    let input: [u8; 9] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let expected: [u8; 9] = [1, 4, 7, 2, 5, 8, 3, 6, 9];

    // SAFETY: the foreign update borrows one fully initialized 9-byte record exclusively
    unsafe {
        let (head, tail) = input.split_at(9 / 2);
        let parts = [Box::<[u8]>::from(head), Box::<[u8]>::from(tail)];
        let record = malloc(9).cast::<u8>();
        assert!(!record.is_null());
        let last = parts[1].as_ptr().add(tail.len() - 1);
        let mut offset = 0;
        for part in parts {
            part.as_ptr()
                .copy_to_nonoverlapping(record.add(offset), part.len());
            offset += part.len();
            drop(part);
        }
        transpose(record);
        assert_eq!(record.cast::<[u8; 9]>().read(), expected);
        // INTENTIONAL UB: the assembler dropped both fragments during the copy
        std::hint::black_box(record.read() ^ last.read());
        free(record.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void transpose(uint8_t *data) {
    // Transpose the square tile across its main diagonal
    for (size_t i = 0; i < 3; ++i) {
        for (size_t j = 0; j < i; ++j) {
            uint8_t tmp = data[3 * i + j];
            data[3 * i + j] = data[3 * j + i];
            data[3 * j + i] = tmp;
        }
    }
}
*/
