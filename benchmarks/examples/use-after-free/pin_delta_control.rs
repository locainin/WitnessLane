//! A pinned page survives a cache flush until its final reader finishes

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn delta(base: *mut u8);
    fn unpin(page: *mut u8);
}

fn main() {
    let input: [u8; 6] = [4, 6, 6, 10, 19, 22];
    let expected: [u8; 6] = [4, 2, 0, 4, 9, 3];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let page = malloc(6 + 1).cast::<u8>();
        assert!(!page.is_null());
        page.write(1);
        input.as_ptr().copy_to_nonoverlapping(page.add(1), 6);
        page.write(page.read() + 1);
        unpin(page);
        delta(page.add(1));
        assert_eq!(page.add(1).cast::<[u8; 6]>().read(), expected);
        unpin(page);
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

void unpin(uint8_t *page) {
    if (--page[0] == 0) free(page);
}
*/
