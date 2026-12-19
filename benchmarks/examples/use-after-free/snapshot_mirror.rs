//! The preview keeps a cursor into the draft instead of rebasing it on the mirrored snapshot

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn mirror(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
    let expected: [u8; 8] = [4, 3, 2, 1, 8, 7, 6, 5];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let draft = malloc(8).cast::<u8>();
        assert!(!draft.is_null());
        input.as_ptr().copy_to_nonoverlapping(draft, 8);
        let snapshot = malloc(8).cast::<u8>();
        assert!(!snapshot.is_null());
        draft.copy_to_nonoverlapping(snapshot, 8);
        let cursor = draft.add(4);
        free(draft.cast());
        mirror(snapshot);
        assert_eq!(snapshot.cast::<[u8; 8]>().read(), expected);
        // INTENTIONAL UB: the cursor still belongs to the discarded draft
        std::hint::black_box(cursor.read());
        free(snapshot.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void mirror(uint8_t *data) {
    // Mirror a grid of pixels within each scanline
    for (size_t row = 0; row < 8; row += 4) {
        for (size_t x = 0; x < 2; ++x) {
            uint8_t tmp = data[row + x];
            data[row + x] = data[row + 3 - x];
            data[row + 3 - x] = tmp;
        }
    }
}
*/
