//! A private snapshot outlives the discarded draft and absorbs all edits

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn whitespace(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [65, 32, 32, 66, 32, 32, 32, 67];
    let expected: [u8; 8] = [65, 32, 66, 32, 67, 0, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let draft = malloc(8).cast::<u8>();
        assert!(!draft.is_null());
        input.as_ptr().copy_to_nonoverlapping(draft, 8);
        let snapshot = malloc(8).cast::<u8>();
        assert!(!snapshot.is_null());
        draft.copy_to_nonoverlapping(snapshot, 8);
        draft.write_bytes(0, 8);
        free(draft.cast());
        whitespace(snapshot);
        assert_eq!(snapshot.cast::<[u8; 8]>().read(), expected);
        free(snapshot.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void whitespace(uint8_t *data) {
    // Collapse adjacent spaces and clear the unused tail
    size_t used = 0;
    for (size_t i = 0; i < 8; ++i) {
        if (data[i] != ' ' || !used || data[used - 1] != ' ') data[used++] = data[i];
    }
    memset(data + used, 0, 8 - used);
}
*/
