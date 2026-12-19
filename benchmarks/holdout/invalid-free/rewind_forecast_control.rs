//! The destructor backs up over a fixed tag to recover the original allocation base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn forecast(base: *mut u8);
    fn retire(payload: *mut u8);
}

fn main() {
    let input: [u8; 7] = [4, 0, 0, 7, 0, 1, 0];
    let expected: [u8; 7] = [4, 4, 4, 7, 7, 1, 1];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let base = malloc(7 + 1).cast::<u8>();
        assert!(!base.is_null());
        base.write(0xa7);
        let payload = base.add(1);
        input.as_ptr().copy_to_nonoverlapping(payload, 7);
        forecast(payload);
        assert_eq!(payload.cast::<[u8; 7]>().read(), expected);
        retire(payload);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void forecast(uint8_t *data) {
    // Propagate the most recent forecast into missing time slots
    uint8_t last = 0;
    for (size_t i = 0; i < 7; ++i) {
        if (data[i])
            last = data[i];
        else
            data[i] = last;
    }
}

void retire(uint8_t *payload) {
    uint8_t *base = payload - 1;
    if (*base != 0xa7) abort();
    free(base);
}
*/
