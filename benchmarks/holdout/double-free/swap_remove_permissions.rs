//! Teardown retains a stale tail entry after moving the final owner into the middle

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn permissions(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 1, 6, 127, 255, 64];
    let expected: [u8; 6] = [0, 1, 2, 7, 8, 1];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut pool = Vec::new();
        for _ in 0..3 {
            let entry = malloc(6).cast::<u8>();
            assert!(!entry.is_null());
            input.as_ptr().copy_to_nonoverlapping(entry, 6);
            pool.push(entry);
        }
        let old_tail = *pool.last().unwrap();
        let removed = pool.swap_remove(1);
        permissions(removed);
        assert_eq!(removed.cast::<[u8; 6]>().read(), expected);
        free(removed.cast());
        assert_eq!(pool.len(), 2);
        for active in pool {
            permissions(active);
            assert_eq!(active.cast::<[u8; 6]>().read(), expected);
            free(active.cast());
        }
        // INTENTIONAL UB: the old tail was already retired at its new index
        free(old_tail.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void permissions(uint8_t *data) {
    // Count enabled permission bits per record
    for (size_t i = 0; i < 6; ++i) {
        uint8_t mask = data[i];
        data[i] = 0;
        while (mask) {
            mask &= mask - 1;
            ++data[i];
        }
    }
}
*/
