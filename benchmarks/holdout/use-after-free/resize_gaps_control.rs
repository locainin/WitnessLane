//! A foreign shrink returns the surviving prefix and retires the larger allocation

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gaps(base: *mut u8);
    fn shrink(packet: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 8] = [15, 0, 23, 17, 0, 9, 0, 41];
    let expected: [u8; 8] = [15, 19, 23, 17, 13, 9, 25, 41];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let packet = malloc(2 * 8).cast::<u8>();
        assert!(!packet.is_null());
        input.as_ptr().copy_to_nonoverlapping(packet, 8);
        packet.add(8).write_bytes(255, 8);
        let prefix = shrink(packet);
        if prefix.is_null() {
            free(packet.cast());
            panic!("shrink failed");
        }
        gaps(prefix);
        assert_eq!(prefix.cast::<[u8; 8]>().read(), expected);
        free(prefix.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gaps(uint8_t *data) {
    // Interpolate isolated missing readings between known neighbors
    for (size_t i = 1; i < 8 - 1; ++i)
        if (!data[i]) data[i] = (data[i - 1] + data[i + 1]) / 2;
}

uint8_t *shrink(uint8_t *packet) { return realloc(packet, 8); }
*/
