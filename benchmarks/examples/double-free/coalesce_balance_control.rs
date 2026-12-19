//! Duplicate entries in a cleanup list lose their claims while all pointers are still live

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
        let first = malloc(5).cast::<u8>();
        assert!(!first.is_null());
        let second = malloc(5).cast::<u8>();
        assert!(!second.is_null());
        input.as_ptr().copy_to_nonoverlapping(first, 5);
        input.as_ptr().copy_to_nonoverlapping(second, 5);
        let mut jobs = [first, second, first, second];
        for i in 0..jobs.len() {
            if jobs[..i].contains(&jobs[i]) {
                jobs[i] = std::ptr::null_mut();
            }
        }
        assert!(jobs[2].is_null() && jobs[3].is_null());
        for job in jobs {
            if job.is_null() {
                continue;
            }
            balance(job);
            assert_eq!(job.cast::<[u8; 5]>().read(), expected);
            free(job.cast());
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
