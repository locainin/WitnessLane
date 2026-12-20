//! A repeated cancellation request finds the retired permission job still queued

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn permissions(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 1, 6, 127, 255, 64];
    let expected: [u8; 6] = [0, 1, 2, 7, 8, 1];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut queue = [None; 3];
        for job in &mut queue {
            let entry = malloc(6).cast::<u8>();
            assert!(!entry.is_null());
            input.as_ptr().copy_to_nonoverlapping(entry, 6);
            permissions(entry);
            assert_eq!(entry.cast::<[u8; 6]>().read(), expected);
            *job = Some(entry);
        }
        for i in [1, 1, 2] {
            // INTENTIONAL UB: copying the option leaves the cancelled job in the queue
            if let Some(entry) = queue[i] {
                free(entry.cast());
            }
        }
        free(queue[0].unwrap().cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void permissions(uint8_t *data) {
    // Count enabled permission bits per record
    for (size_t i = 0; i < 6; ++i) {
        uint8_t mask = data[i];
        data[i] = 0;
        while (mask) {
            mask &= mask - 1;
            ++data[i];
        }
    }
}
*/
