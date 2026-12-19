//! The child is detached before the parent and its remaining children are destroyed

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn mirror(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
    let expected: [u8; 8] = [4, 3, 2, 1, 8, 7, 6, 5];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut children = Box::new([std::ptr::null_mut::<u8>(); 2]);
        for slot in children.iter_mut() {
            *slot = malloc(8).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(children[1], 8);
        let saved = std::mem::replace(&mut children[1], std::ptr::null_mut());
        for &slot in children.iter() {
            free(slot.cast());
        }
        drop(children);
        mirror(saved);
        assert_eq!(saved.cast::<[u8; 8]>().read(), expected);
        free(saved.cast());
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
*/
