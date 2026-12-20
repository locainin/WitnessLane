//! Two cleanup paths take independent copies of the same owner slot

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn units(base: *mut u8);
    fn dispose(slot: *mut *mut u8);
}

fn main() {
    let input: [u8; 6] = [65, 0, 125, 0, 59, 0];
    let expected: [u8; 6] = [1, 5, 2, 5, 0, 59];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let entry = malloc(6).cast::<u8>();
        assert!(!entry.is_null());
        input.as_ptr().copy_to_nonoverlapping(entry, 6);
        units(entry);
        assert_eq!(entry.cast::<[u8; 6]>().read(), expected);
        let mut slot = entry;
        let mut fallback = slot;
        dispose(&raw mut slot);
        assert!(slot.is_null());
        // INTENTIONAL UB: clearing the primary slot did not invalidate its copy
        dispose(&raw mut fallback);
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

void dispose(uint8_t **slot) {
    uint8_t *owned = *slot;
    *slot = NULL;
    if (owned) free(owned);
}
*/
