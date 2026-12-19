//! The reader retains the payload while C relinquishes the producer's claim

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn finish_publication(message: *mut u8);
}

fn main() {
    // SAFETY: the claims and payload occupy distinct bytes in a single-threaded run
    unsafe {
        let message = malloc(2).cast::<u8>();
        assert!(!message.is_null());
        message.write(2);
        message.add(1).write(17);
        finish_publication(message);

        // The remaining claim belongs to this reader
        assert_eq!(message.read(), 1);
        assert_eq!(message.add(1).read(), 51);
        free(message.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

void finish_publication(uint8_t *message) {
    message[1] *= 3;
    if (--message[0] == 0) free(message);
}
*/
