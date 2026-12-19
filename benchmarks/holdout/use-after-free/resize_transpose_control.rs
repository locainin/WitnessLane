//! A foreign shrink returns the surviving prefix and retires the larger allocation

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn transpose(base: *mut u8);
    fn shrink(packet: *mut u8) -> *mut u8;
}

fn main() {
    let input: [u8; 9] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let expected: [u8; 9] = [1, 4, 7, 2, 5, 8, 3, 6, 9];

    // SAFETY: the foreign update borrows one fully initialized 9-byte record exclusively
    unsafe {
        let packet = malloc(2 * 9).cast::<u8>();
        assert!(!packet.is_null());
        input.as_ptr().copy_to_nonoverlapping(packet, 9);
        packet.add(9).write_bytes(255, 9);
        let prefix = shrink(packet);
        if prefix.is_null() {
            free(packet.cast());
            panic!("shrink failed");
        }
        transpose(prefix);
        assert_eq!(prefix.cast::<[u8; 9]>().read(), expected);
        free(prefix.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void transpose(uint8_t *data) {
    // Transpose the square tile across its main diagonal
    for (size_t i = 0; i < 3; ++i) {
        for (size_t j = 0; j < i; ++j) {
            uint8_t tmp = data[3 * i + j];
            data[3 * i + j] = data[3 * j + i];
            data[3 * j + i] = tmp;
        }
    }
}

uint8_t *shrink(uint8_t *packet) { return realloc(packet, 9); }
*/
