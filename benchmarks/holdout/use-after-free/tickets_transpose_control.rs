//! A stale ticket cannot resolve to the replacement allocation in a recycled slot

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
        let old = malloc(9).cast::<u8>();
        assert!(!old.is_null());
        input.as_ptr().copy_to_nonoverlapping(old, 9);
        transpose(old);
        assert_eq!(old.cast::<[u8; 9]>().read(), expected);
        let mut generation = 1;
        let tickets = [generation, generation + 1];
        free(old.cast());
        generation += 1;
        let current = malloc(9).cast::<u8>();
        assert!(!current.is_null());
        input.as_ptr().copy_to_nonoverlapping(current, 9);
        let mut edits = 0;
        for ticket in tickets {
            if ticket == generation {
                transpose(current);
                edits += 1;
            }
        }
        assert_eq!(edits, 1);
        assert_eq!(current.cast::<[u8; 9]>().read(), expected);
        free(current.cast());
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
