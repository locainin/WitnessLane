//! A pinned page survives a cache flush until its final reader finishes

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn mirror(base: *mut u8);
    fn unpin(page: *mut u8);
}

fn main() {
    let input: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
    let expected: [u8; 8] = [4, 3, 2, 1, 8, 7, 6, 5];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let page = malloc(8 + 1).cast::<u8>();
        assert!(!page.is_null());
        page.write(1);
        input.as_ptr().copy_to_nonoverlapping(page.add(1), 8);
        page.write(page.read() + 1);
        unpin(page);
        mirror(page.add(1));
        assert_eq!(page.add(1).cast::<[u8; 8]>().read(), expected);
        unpin(page);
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

void unpin(uint8_t *page) {
    if (--page[0] == 0) free(page);
}
*/
