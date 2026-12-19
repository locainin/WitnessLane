//! Duplicate entries in a cleanup list lose their claims while all pointers are still live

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
            rank(job);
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
