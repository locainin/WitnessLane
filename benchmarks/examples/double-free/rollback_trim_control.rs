//! Rollback releases only completed stages and the committed record has a separate owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn trim(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 0, 16, 13, 19, 80];
    let expected: [u8; 6] = [14, 0, 0, 0, 3, 64];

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
                trim(record);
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

void trim(uint8_t *data) {
    // Subtract the black level from each intensity without underflow
    for (size_t i = 0; i < 6; ++i) {
        if (data[i] < 16)
            data[i] = 0;
        else
            data[i] -= 16;
    }
}
*/
