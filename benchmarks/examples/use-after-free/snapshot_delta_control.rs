//! A private snapshot outlives the discarded draft and absorbs all edits

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn delta(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [4, 6, 6, 10, 19, 22];
    let expected: [u8; 6] = [4, 2, 0, 4, 9, 3];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let draft = malloc(6).cast::<u8>();
        assert!(!draft.is_null());
        input.as_ptr().copy_to_nonoverlapping(draft, 6);
        let snapshot = malloc(6).cast::<u8>();
        assert!(!snapshot.is_null());
        draft.copy_to_nonoverlapping(snapshot, 6);
        draft.write_bytes(0, 6);
        free(draft.cast());
        delta(snapshot);
        assert_eq!(snapshot.cast::<[u8; 6]>().read(), expected);
        free(snapshot.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void delta(uint8_t *data) {
    // Convert cumulative meter readings to increments, keeping the initial reading
    for (size_t i = 6 - 1; i > 0; --i)
        data[i] -= data[i - 1];
}
*/
