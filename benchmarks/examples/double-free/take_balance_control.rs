//! Both cleanup paths use the same slot and only the first can take its owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn balance(base: *mut u8);
    fn dispose(slot: *mut *mut u8);
}

fn main() {
    let input: [u8; 5] = [7, 11, 5, 0, 4];
    let expected: [u8; 5] = [7, 18, 23, 23, 27];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        let entry = malloc(5).cast::<u8>();
        assert!(!entry.is_null());
        input.as_ptr().copy_to_nonoverlapping(entry, 5);
        balance(entry);
        assert_eq!(entry.cast::<[u8; 5]>().read(), expected);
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

void balance(uint8_t *data) {
    // Apply deposits in order to obtain running account balances
    for (size_t i = 1; i < 5; ++i)
        data[i] += data[i - 1];
}

void dispose(uint8_t **slot) {
    uint8_t *owned = *slot;
    *slot = NULL;
    if (owned) free(owned);
}
*/
