//! A scoped worker reads the frame in C and returns a digest by value

use std::ffi::c_void;
use std::thread;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn weighted_sum(frame: *const u8) -> u32;
}

fn main() {
    // SAFETY: four bytes are allocated and initialized before sharing
    let base = unsafe { malloc(4) }.cast::<u8>();
    assert!(!base.is_null());
    unsafe { base.cast::<[u8; 4]>().write([3, 5, 7, 9]) };

    let digest = thread::scope(|scope| {
        // SAFETY: C reads the four bytes without retaining their address
        let frame = unsafe { &*base.cast::<[u8; 4]>() };
        let worker = scope.spawn(move || unsafe { weighted_sum(frame.as_ptr()) });
        worker.join().expect("digest worker failed")
    });
    // SAFETY: the worker and its borrow ended before this release
    unsafe { free(base.cast()) };
    assert_eq!(digest, 70);
}

// C code
/*
#include <stdint.h>

uint32_t weighted_sum(const uint8_t *frame) {
    uint32_t sum = 0;
    for (uint32_t i = 0; i < 4; ++i) sum += (i + 1) * frame[i];
    return sum;
}
*/
