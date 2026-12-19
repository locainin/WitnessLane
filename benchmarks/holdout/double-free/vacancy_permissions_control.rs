//! A transfer into an occupied destination fails without consuming either owner

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn permissions(base: *mut u8);
    fn move_if_empty(source: *mut *mut u8, target: *mut *mut u8) -> u8;
}

fn main() {
    let input: [u8; 6] = [0, 1, 6, 127, 255, 64];
    let expected: [u8; 6] = [0, 1, 2, 7, 8, 1];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let first = malloc(6).cast::<u8>();
        assert!(!first.is_null());
        let second = malloc(6).cast::<u8>();
        assert!(!second.is_null());
        input.as_ptr().copy_to_nonoverlapping(first, 6);
        input.as_ptr().copy_to_nonoverlapping(second, 6);
        let mut source = first;
        let mut target = second;
        assert_eq!(move_if_empty(&raw mut source, &raw mut target), 0);
        permissions(target);
        assert_eq!(target.cast::<[u8; 6]>().read(), expected);
        free(target.cast());
        target = std::ptr::null_mut();
        assert_eq!(move_if_empty(&raw mut source, &raw mut target), 1);
        assert!(source.is_null() && !target.is_null());
        permissions(target);
        assert_eq!(target.cast::<[u8; 6]>().read(), expected);
        free(target.cast());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void permissions(uint8_t *data) {
    // Count enabled permission bits per record
    for (size_t i = 0; i < 6; ++i) {
        uint8_t mask = data[i];
        data[i] = 0;
        while (mask) {
            mask &= mask - 1;
            ++data[i];
        }
    }
}

uint8_t move_if_empty(uint8_t **source, uint8_t **target) {
    if (*target || !*source) return 0;
    *target = *source;
    *source = NULL;
    return 1;
}
*/
