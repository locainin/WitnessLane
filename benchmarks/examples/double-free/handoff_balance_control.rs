//! The receiver consumes accepted jobs while the sender retires rejected jobs

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn balance(base: *mut u8);
    fn submit(job: *mut u8, available: usize) -> u8;
}

fn main() {
    let input: [u8; 5] = [7, 11, 5, 0, 4];
    let expected: [u8; 5] = [7, 18, 23, 23, 27];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        for available in [0, 1] {
            let job = malloc(5).cast::<u8>();
            assert!(!job.is_null());
            input.as_ptr().copy_to_nonoverlapping(job, 5);
            balance(job);
            assert_eq!(job.cast::<[u8; 5]>().read(), expected);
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

void balance(uint8_t *data) {
    // Apply deposits in order to obtain running account balances
    for (size_t i = 1; i < 5; ++i)
        data[i] += data[i - 1];
}

uint8_t submit(uint8_t *job, size_t available) {
    if (!available) return 0;
    free(job);
    return 1;
}
*/
