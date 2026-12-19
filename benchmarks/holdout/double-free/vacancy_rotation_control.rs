//! A transfer into an occupied destination fails without consuming either owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn rotation(base: *mut u8);
    fn move_if_empty(source: *mut *mut u8, target: *mut *mut u8) -> u8;
}

fn main() {
    let input: [u8; 5] = [4, 9, 1, 8, 2];
    let expected: [u8; 5] = [9, 1, 8, 2, 4];

    // SAFETY: the foreign update borrows one fully initialized 5-byte record exclusively
    unsafe {
        let first = malloc(5).cast::<u8>();
        assert!(!first.is_null());
        let second = malloc(5).cast::<u8>();
        assert!(!second.is_null());
        input.as_ptr().copy_to_nonoverlapping(first, 5);
        input.as_ptr().copy_to_nonoverlapping(second, 5);
        let mut source = first;
        let mut target = second;
        assert_eq!(move_if_empty(&raw mut source, &raw mut target), 0);
        rotation(target);
        assert_eq!(target.cast::<[u8; 5]>().read(), expected);
        free(target.cast());
        target = std::ptr::null_mut();
        assert_eq!(move_if_empty(&raw mut source, &raw mut target), 1);
        assert!(source.is_null() && !target.is_null());
        rotation(target);
        assert_eq!(target.cast::<[u8; 5]>().read(), expected);
        free(target.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void rotation(uint8_t *data) {
    // Advance the duty roster by one shift
    uint8_t first = data[0];
    memmove(data, data + 1, 5 - 1);
    data[5 - 1] = first;
}

uint8_t move_if_empty(uint8_t **source, uint8_t **target) {
    if (*target || !*source) return 0;
    *target = *source;
    *source = NULL;
    return 1;
}
*/
