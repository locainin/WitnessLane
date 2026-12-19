//! A stale ticket cannot resolve to the replacement allocation in a recycled slot

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gaps(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [15, 0, 23, 17, 0, 9, 0, 41];
    let expected: [u8; 8] = [15, 19, 23, 17, 13, 9, 25, 41];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let old = malloc(8).cast::<u8>();
        assert!(!old.is_null());
        input.as_ptr().copy_to_nonoverlapping(old, 8);
        gaps(old);
        assert_eq!(old.cast::<[u8; 8]>().read(), expected);
        let mut generation = 1;
        let tickets = [generation, generation + 1];
        free(old.cast());
        generation += 1;
        let current = malloc(8).cast::<u8>();
        assert!(!current.is_null());
        input.as_ptr().copy_to_nonoverlapping(current, 8);
        let mut edits = 0;
        for ticket in tickets {
            if ticket == generation {
                gaps(current);
                edits += 1;
            }
        }
        assert_eq!(edits, 1);
        assert_eq!(current.cast::<[u8; 8]>().read(), expected);
        free(current.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gaps(uint8_t *data) {
    // Interpolate isolated missing readings between known neighbors
    for (size_t i = 1; i < 8 - 1; ++i)
        if (!data[i]) data[i] = (data[i - 1] + data[i + 1]) / 2;
}
*/
