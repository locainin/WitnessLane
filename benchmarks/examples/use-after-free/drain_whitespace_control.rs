//! The owner drains a pending callback before releasing its input

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>);
}

fn main() {
    let input: [u8; 8] = [65, 32, 32, 66, 32, 32, 32, 67];
    let expected: [u8; 8] = [65, 32, 66, 32, 67, 0, 0, 0];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let record = malloc(8).cast::<u8>();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 8);
        let mut pending = None;
        schedule(&raw mut pending);
        let apply = pending.take().expect("callback was not scheduled");
        apply(record);
        assert_eq!(record.cast::<[u8; 8]>().read(), expected);
        free(record.cast());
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

void schedule(void (**pending)(uint8_t *)) { *pending = whitespace; }
*/
