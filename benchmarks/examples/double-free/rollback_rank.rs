//! Commit releases the ranked record without removing it from the rollback stack

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn rank(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [80, 13, 32, 13, 77, 21];
    let expected: [u8; 6] = [13, 13, 21, 32, 77, 80];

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
            if stages.len() == 3 {
                let record = *stages.last().unwrap();
                rank(record);
                assert_eq!(record.cast::<[u8; 6]>().read(), expected);
                free(record.cast());
            }
            // INTENTIONAL UB: rollback visits the committed record a second time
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
*/
