//! The child is detached before the parent and its remaining children are destroyed

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn whitespace(base: *mut u8);
}

fn main() {
    let input: [u8; 8] = [65, 32, 32, 66, 32, 32, 32, 67];
    let expected: [u8; 8] = [65, 32, 66, 32, 67, 0, 0, 0];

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
        whitespace(saved);
        assert_eq!(saved.cast::<[u8; 8]>().read(), expected);
        free(saved.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void whitespace(uint8_t *data) {
    // Collapse adjacent spaces and clear the unused tail
    size_t used = 0;
    for (size_t i = 0; i < 8; ++i) {
        if (data[i] != ' ' || !used || data[used - 1] != ' ') data[used++] = data[i];
    }
    memset(data + used, 0, 8 - used);
}
*/
