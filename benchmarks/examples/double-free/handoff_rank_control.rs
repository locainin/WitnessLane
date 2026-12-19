//! The receiver consumes accepted jobs while the sender retires rejected jobs

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn rank(base: *mut u8);
    fn submit(job: *mut u8, available: usize) -> u8;
}

fn main() {
    let input: [u8; 6] = [80, 13, 32, 13, 77, 21];
    let expected: [u8; 6] = [13, 13, 21, 32, 77, 80];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        for available in [0, 1] {
            let job = malloc(6).cast::<u8>();
            assert!(!job.is_null());
            input.as_ptr().copy_to_nonoverlapping(job, 6);
            rank(job);
            assert_eq!(job.cast::<[u8; 6]>().read(), expected);
            if submit(job, available) == 0 {
                free(job.cast());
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

uint8_t submit(uint8_t *job, size_t available) {
    if (!available) return 0;
    free(job);
    return 1;
}
*/
