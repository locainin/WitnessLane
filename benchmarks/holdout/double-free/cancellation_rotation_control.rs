//! Cancellation removes a queued job before the normal completion pass

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn rotation(base: *mut u8);
}

fn main() {
    let input: [u8; 5] = [4, 9, 1, 8, 2];
    let expected: [u8; 5] = [9, 1, 8, 2, 4];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        let mut queue = [None; 3];
        for job in &mut queue {
            let entry = malloc(5).cast::<u8>();
            assert!(!entry.is_null());
            input.as_ptr().copy_to_nonoverlapping(entry, 5);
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
            rotation(job);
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

void rotation(uint8_t *data) {
    // Advance the duty roster by one shift
    uint8_t first = data[0];
    memmove(data, data + 1, 5 - 1);
    data[5 - 1] = first;
}
*/
