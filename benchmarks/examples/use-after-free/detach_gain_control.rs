//! The child is detached before the parent and its remaining children are destroyed

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn gain(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 3, 127, 128, 177, 250];
    let expected: [u8; 6] = [0, 6, 254, 255, 255, 255];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut children = Box::new([std::ptr::null_mut::<u8>(); 2]);
        for slot in children.iter_mut() {
            *slot = malloc(6).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(children[1], 6);
        let saved = std::mem::replace(&mut children[1], std::ptr::null_mut());
        for &slot in children.iter() {
            free(slot.cast());
        }
        drop(children);
        gain(saved);
        assert_eq!(saved.cast::<[u8; 6]>().read(), expected);
        free(saved.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gain(uint8_t *data) {
    // Double sample amplitude with saturation at the byte limit
    for (size_t i = 0; i < 6; ++i)
        data[i] = data[i] > 127 ? 255 : data[i] * 2;
}
*/
