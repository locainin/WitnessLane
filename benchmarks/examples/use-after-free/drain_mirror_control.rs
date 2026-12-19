//! The owner drains a pending callback before releasing its input

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>);
}

fn main() {
    let input: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
    let expected: [u8; 8] = [4, 3, 2, 1, 8, 7, 6, 5];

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

void schedule(void (**pending)(uint8_t *)) { *pending = mirror; }
*/
