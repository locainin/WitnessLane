//! The sender uses the rejection cleanup path for accepted jobs as well

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn trim(base: *mut u8);
    fn submit(job: *mut u8, available: usize) -> u8;
}

fn main() {
    let input: [u8; 6] = [30, 0, 16, 13, 19, 80];
    let expected: [u8; 6] = [14, 0, 0, 0, 3, 64];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        for available in [0, 1] {
            let job = malloc(6).cast::<u8>();
            assert!(!job.is_null());
            input.as_ptr().copy_to_nonoverlapping(job, 6);
            trim(job);
            assert_eq!(job.cast::<[u8; 6]>().read(), expected);
            let accepted = submit(job, available);
            assert_eq!(usize::from(accepted), available);
            // INTENTIONAL UB: the receiver consumed the second job
            free(job.cast());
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

uint8_t submit(uint8_t *job, size_t available) {
    if (!available) return 0;
    free(job);
    return 1;
}
*/
