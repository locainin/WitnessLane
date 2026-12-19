//! A stale ticket cannot resolve to the replacement allocation in a recycled slot

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn palette(base: *mut u8);
}

fn main() {
    let input: [u8; 7] = [3, 1, 0, 1, 2, 0, 2];
    let expected: [u8; 7] = [250, 60, 20, 60, 140, 20, 140];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let old = malloc(7).cast::<u8>();
        assert!(!old.is_null());
        input.as_ptr().copy_to_nonoverlapping(old, 7);
        palette(old);
        assert_eq!(old.cast::<[u8; 7]>().read(), expected);
        let mut generation = 1;
        let tickets = [generation, generation + 1];
        free(old.cast());
        generation += 1;
        let current = malloc(7).cast::<u8>();
        assert!(!current.is_null());
        input.as_ptr().copy_to_nonoverlapping(current, 7);
        let mut edits = 0;
        for ticket in tickets {
            if ticket == generation {
                palette(current);
                edits += 1;
            }
        }
        assert_eq!(edits, 1);
        assert_eq!(current.cast::<[u8; 7]>().read(), expected);
        free(current.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void palette(uint8_t *data) {
    // Resolve indexed colors through a brightness palette
    const uint8_t colors[] = {20, 60, 140, 250};
    for (size_t i = 0; i < 7; ++i) {
        if (data[i] >= sizeof colors) abort();
        data[i] = colors[data[i]];
    }
}
*/
