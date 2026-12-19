//! Both cleanup paths use the same slot and only the first can take its owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn trim(base: *mut u8);
    fn dispose(slot: *mut *mut u8);
}

fn main() {
    let input: [u8; 6] = [30, 0, 16, 13, 19, 80];
    let expected: [u8; 6] = [14, 0, 0, 0, 3, 64];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let entry = malloc(6).cast::<u8>();
        assert!(!entry.is_null());
        input.as_ptr().copy_to_nonoverlapping(entry, 6);
        trim(entry);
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

void trim(uint8_t *data) {
    // Subtract the black level from each intensity without underflow
    for (size_t i = 0; i < 6; ++i) {
        if (data[i] < 16)
            data[i] = 0;
        else
            data[i] -= 16;
    }
}

void dispose(uint8_t **slot) {
    uint8_t *owned = *slot;
    *slot = NULL;
    if (owned) free(owned);
}
*/
