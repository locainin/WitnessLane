//! Duplicate entries in a cleanup list lose their claims while all pointers are still live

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
        let first = malloc(6).cast::<u8>();
        assert!(!first.is_null());
        let second = malloc(6).cast::<u8>();
        assert!(!second.is_null());
        input.as_ptr().copy_to_nonoverlapping(first, 6);
        input.as_ptr().copy_to_nonoverlapping(second, 6);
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
            units(job);
            assert_eq!(job.cast::<[u8; 6]>().read(), expected);
            free(job.cast());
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
