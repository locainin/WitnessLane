//! The destructor backs up over a fixed tag to recover the original allocation base

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn channels(base: *mut u8);
    fn retire(payload: *mut u8);
}

fn main() {
    let input: [u8; 6] = [1, 10, 2, 20, 3, 30];
    let expected: [u8; 6] = [1, 2, 3, 10, 20, 30];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let base = malloc(6 + 1).cast::<u8>();
        assert!(!base.is_null());
        base.write(0xa7);
        let payload = base.add(1);
        input.as_ptr().copy_to_nonoverlapping(payload, 6);
        channels(payload);
        assert_eq!(payload.cast::<[u8; 6]>().read(), expected);
        retire(payload);
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void channels(uint8_t *data) {
    // Separate interleaved stereo samples into left and right planes
    uint8_t stereo[6];
    memcpy(stereo, data, 6);
    for (size_t i = 0; i < 6 / 2; ++i) {
        data[i] = stereo[2 * i];
        data[6 / 2 + i] = stereo[2 * i + 1];
    }
}

void retire(uint8_t *payload) {
    uint8_t *base = payload - 1;
    if (*base != 0xa7) abort();
    free(base);
}
*/
