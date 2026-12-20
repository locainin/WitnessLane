//! The parent still owns the meter record when the caller saves a view of the last increment

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn delta(base: *mut u8);
}

fn main() {
    let input: [u8; 6] = [4, 6, 6, 10, 19, 22];
    let expected: [u8; 6] = [4, 2, 0, 4, 9, 3];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let mut children = Box::new([std::ptr::null_mut::<u8>(); 2]);
        for slot in children.iter_mut() {
            *slot = malloc(6).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(children[1], 6);
        let saved = children[1];
        delta(saved);
        assert_eq!(saved.cast::<[u8; 6]>().read(), expected);
        let last = saved.add(5);
        for &slot in children.iter() {
            free(slot.cast());
        }
        drop(children);
        // INTENTIONAL UB: parent cleanup already released the selected child
        std::hint::black_box(last.read());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void delta(uint8_t *data) {
    // Convert cumulative meter readings to increments, keeping the initial reading
    for (size_t i = 6 - 1; i > 0; --i)
        data[i] -= data[i - 1];
}
*/
