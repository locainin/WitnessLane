//! The owner drains a pending callback before releasing its input

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>);
}

fn main() {
    let input: [u8; 6] = [0, 3, 127, 128, 177, 250];
    let expected: [u8; 6] = [0, 6, 254, 255, 255, 255];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let record = malloc(6).cast::<u8>();
        assert!(!record.is_null());
        input.as_ptr().copy_to_nonoverlapping(record, 6);
        let mut pending = None;
        schedule(&raw mut pending);
        let apply = pending.take().expect("callback was not scheduled");
        apply(record);
        assert_eq!(record.cast::<[u8; 6]>().read(), expected);
        free(record.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gain(uint8_t *data) {
    // Double sample amplitude with saturation at the byte limit
    for (size_t i = 0; i < 6; ++i)
        data[i] = data[i] > 127 ? 255 : data[i] * 2;
}

void schedule(void (**pending)(uint8_t *)) { *pending = gain; }
*/
