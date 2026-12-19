//! The destructor verifies the tag but forgets to adjust the release address

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn normalize_time(base: *mut u8);
    fn retire(payload: *mut u8);
}

fn main() {
    let input: [u8; 6] = [23, 75, 13, 15, 9, 122];
    let expected: [u8; 6] = [0, 15, 13, 15, 11, 2];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let base = malloc(6 + 1).cast::<u8>();
        assert!(!base.is_null());
        base.write(0xa7);
        let payload = base.add(1);
        input.as_ptr().copy_to_nonoverlapping(payload, 6);
        normalize_time(payload);
        assert_eq!(payload.cast::<[u8; 6]>().read(), expected);
        retire(payload);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void normalize_time(uint8_t *data) {
    // Normalize minute overflow in a sequence of hour and minute pairs
    for (size_t i = 0; i < 6; i += 2) {
        data[i] = (data[i] + data[i + 1] / 60) % 24;
        data[i + 1] %= 60;
    }
}

void retire(uint8_t *payload) {
    uint8_t *base = payload - 1;
    if (*base != 0xa7) abort();
    // INTENTIONAL UB: the tagged record starts one byte before the payload
    free(payload);
}
*/
