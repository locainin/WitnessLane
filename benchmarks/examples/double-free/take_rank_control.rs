//! Both cleanup paths use the same slot and only the first can take its owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn rank(base: *mut u8);
    fn dispose(slot: *mut *mut u8);
}

fn main() {
    let input: [u8; 6] = [80, 13, 32, 13, 77, 21];
    let expected: [u8; 6] = [13, 13, 21, 32, 77, 80];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let entry = malloc(6).cast::<u8>();
        assert!(!entry.is_null());
        input.as_ptr().copy_to_nonoverlapping(entry, 6);
        rank(entry);
        assert_eq!(entry.cast::<[u8; 6]>().read(), expected);
        let mut slot = entry;
        dispose(&raw mut slot);
        assert!(slot.is_null());
        dispose(&raw mut slot);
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

void dispose(uint8_t **slot) {
    uint8_t *owned = *slot;
    *slot = NULL;
    if (owned) free(owned);
}
*/
