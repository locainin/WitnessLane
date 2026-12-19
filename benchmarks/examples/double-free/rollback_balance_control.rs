//! Rollback releases only completed stages and the committed record has a separate owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn balance(base: *mut u8);
}

fn main() {
    let input: [u8; 5] = [7, 11, 5, 0, 4];
    let expected: [u8; 5] = [7, 18, 23, 23, 27];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        for completed in 1..=3 {
            let mut stages = Vec::<*mut u8>::new();
            for _ in 0..completed {
                let stage = malloc(5).cast::<u8>();
                assert!(!stage.is_null());
                if let Some(&last) = stages.last() {
                    last.copy_to_nonoverlapping(stage, 5);
                } else {
                    input.as_ptr().copy_to_nonoverlapping(stage, 5);
                }
                stages.push(stage);
            }
            // Commit pops the final record before the rollback loop
            if stages.len() == 3 {
                let record = stages.pop().unwrap();
                balance(record);
                assert_eq!(record.cast::<[u8; 5]>().read(), expected);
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

void balance(uint8_t *data) {
    // Apply deposits in order to obtain running account balances
    for (size_t i = 1; i < 5; ++i)
        data[i] += data[i - 1];
}
*/
