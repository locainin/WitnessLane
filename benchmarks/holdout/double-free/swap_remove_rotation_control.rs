//! Removing a middle element moves the last owner into the hole before pool teardown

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
        let mut pool = Vec::new();
        for _ in 0..3 {
            let entry = malloc(5).cast::<u8>();
            assert!(!entry.is_null());
            input.as_ptr().copy_to_nonoverlapping(entry, 5);
            pool.push(entry);
        }
        let removed = pool.swap_remove(1);
        rotation(removed);
        assert_eq!(removed.cast::<[u8; 5]>().read(), expected);
        free(removed.cast());
        assert_eq!(pool.len(), 2);
        for active in pool {
            rotation(active);
            assert_eq!(active.cast::<[u8; 5]>().read(), expected);
            free(active.cast());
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
