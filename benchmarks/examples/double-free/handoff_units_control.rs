//! The receiver consumes accepted jobs while the sender retires rejected jobs

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn units(base: *mut u8);
    fn submit(job: *mut u8, available: usize) -> u8;
}

fn main() {
    let input: [u8; 6] = [65, 0, 125, 0, 59, 0];
    let expected: [u8; 6] = [1, 5, 2, 5, 0, 59];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        for available in [0, 1] {
            let job = malloc(6).cast::<u8>();
            assert!(!job.is_null());
            input.as_ptr().copy_to_nonoverlapping(job, 6);
            units(job);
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

void units(uint8_t *data) {
    // Split a duration in seconds into minutes and seconds per record
    for (size_t i = 0; i < 6; i += 2) {
        data[i + 1] = data[i] % 60;
        data[i] /= 60;
    }
}

uint8_t submit(uint8_t *job, size_t available) {
    if (!available) return 0;
    free(job);
    return 1;
}
*/
