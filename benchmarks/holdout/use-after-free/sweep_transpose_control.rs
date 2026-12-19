//! The first sweep preserves marked work until the editor clears its live mark

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn transpose(base: *mut u8);
    fn sweep(pool: *mut *mut u8, live: *const u8);
}

fn main() {
    let input: [u8; 9] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let expected: [u8; 9] = [1, 4, 7, 2, 5, 8, 3, 6, 9];

    // SAFETY: the foreign update borrows one fully initialized 9-byte record exclusively
    unsafe {
        let mut pool = [std::ptr::null_mut::<u8>(); 3];
        let mut live = [0, 1, 0];
        for slot in &mut pool {
            *slot = malloc(9).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(pool[1], 9);
        sweep(pool.as_mut_ptr(), live.as_ptr());
        assert!(pool[0].is_null() && !pool[1].is_null() && pool[2].is_null());
        transpose(pool[1]);
        assert_eq!(pool[1].cast::<[u8; 9]>().read(), expected);
        live[1] = 0;
        sweep(pool.as_mut_ptr(), live.as_ptr());
        assert!(pool[1].is_null());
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

void sweep(uint8_t **pool, const uint8_t *live) {
    for (size_t i = 0; i < 3; ++i) {
        if (!live[i] && pool[i]) {
            free(pool[i]);
            pool[i] = NULL;
        }
    }
}
*/
