//! A foreign shrink returns the surviving prefix and retires the larger allocation

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn palette(base: *mut u8);
    fn shrink(packet: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 7] = [3, 1, 0, 1, 2, 0, 2];
    let expected: [u8; 7] = [250, 60, 20, 60, 140, 20, 140];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let packet = malloc(2 * 7).cast::<u8>();
        assert!(!packet.is_null());
        input.as_ptr().copy_to_nonoverlapping(packet, 7);
        packet.add(7).write_bytes(255, 7);
        let prefix = shrink(packet);
        if prefix.is_null() {
            free(packet.cast());
            panic!("shrink failed");
        }
        palette(prefix);
        assert_eq!(prefix.cast::<[u8; 7]>().read(), expected);
        free(prefix.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void palette(uint8_t *data) {
    // Resolve indexed colors through a brightness palette
    const uint8_t colors[] = {20, 60, 140, 250};
    for (size_t i = 0; i < 7; ++i) {
        if (data[i] >= sizeof colors) abort();
        data[i] = colors[data[i]];
    }
}

uint8_t *shrink(uint8_t *packet) { return realloc(packet, 7); }
*/
