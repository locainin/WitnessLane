//! Cancellation removes a queued job before the normal completion pass

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn receipt(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [2, 23, 5, 4, 0, 19];
    let expected: [u8; 6] = [2, 46, 5, 20, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut queue = [None; 3];
        for job in &mut queue {
            let entry = malloc(6).cast::<u8>();
            assert!(!entry.is_null());
            input.as_ptr().copy_to_nonoverlapping(entry, 6);
            *job = Some(entry);
        }
        let mut cancelled = 0;
        for i in [1, 1, 2] {
            if let Some(entry) = queue[i].take() {
                free(entry.cast());
                cancelled += 1;
            }
        }
        assert_eq!(cancelled, 2);
        for job in queue.into_iter().flatten() {
            receipt(job);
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

void receipt(uint8_t *data) {
    // Compute line totals from quantity and unit price
    for (size_t i = 0; i < 6; i += 2)
        data[i + 1] *= data[i];
}
*/
