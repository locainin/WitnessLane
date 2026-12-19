//! The owner drains a pending callback before releasing its input

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>);
}

fn main() {
    let input: [u8; 6] = [4, 6, 6, 10, 19, 22];
    let expected: [u8; 6] = [4, 2, 0, 4, 9, 3];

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

void delta(uint8_t *data) {
    // Convert cumulative meter readings to increments, keeping the initial reading
    for (size_t i = 6 - 1; i > 0; --i)
        data[i] -= data[i - 1];
}

void schedule(void (**pending)(uint8_t *)) { *pending = delta; }
*/
