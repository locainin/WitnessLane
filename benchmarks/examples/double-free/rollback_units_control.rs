//! Rollback releases only completed stages and the committed record has a separate owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn units(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [65, 0, 125, 0, 59, 0];
    let expected: [u8; 6] = [1, 5, 2, 5, 0, 59];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        for completed in 1..=3 {
            let mut stages = Vec::<*mut u8>::new();
            for _ in 0..completed {
                let stage = malloc(6).cast::<u8>();
                assert!(!stage.is_null());
                if let Some(&last) = stages.last() {
                    last.copy_to_nonoverlapping(stage, 6);
                } else {
                    input.as_ptr().copy_to_nonoverlapping(stage, 6);
                }
                stages.push(stage);
            }
            // Commit pops the final record before the rollback loop
            if stages.len() == 3 {
                let record = stages.pop().unwrap();
                units(record);
                assert_eq!(record.cast::<[u8; 6]>().read(), expected);
                free(record.cast());
            }
            while let Some(stage) = stages.pop() {
                free(stage.cast());
            }
        }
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
*/
