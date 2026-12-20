//! The cache drops its last claim before the reader tests the amplified sample for clipping

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn gain(base: *mut u8);
    fn unpin(page: *mut u8);
}

fn main() {
    let input: [u8; 6] = [0, 3, 127, 128, 177, 250];
    let expected: [u8; 6] = [0, 6, 254, 255, 255, 255];

    // SAFETY: the foreign update borrows one fully initialized 6-byte record exclusively
    unsafe {
        let page = malloc(6 + 1).cast::<u8>();
        assert!(!page.is_null());
        page.write(1);
        input.as_ptr().copy_to_nonoverlapping(page.add(1), 6);
        gain(page.add(1));
        assert_eq!(page.add(1).cast::<[u8; 6]>().read(), expected);
        unpin(page);
        // INTENTIONAL UB: the reader never pinned the page
        std::hint::black_box(page.add(4).read() == u8::MAX);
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

void unpin(uint8_t *page) {
    if (--page[0] == 0) free(page);
}
*/
