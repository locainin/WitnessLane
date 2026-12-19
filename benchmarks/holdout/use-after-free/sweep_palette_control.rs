//! The first sweep preserves marked work until the editor clears its live mark

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn palette(base: *mut u8);
    fn sweep(pool: *mut *mut u8, live: *const u8);
}

fn main() {
    let input: [u8; 7] = [3, 1, 0, 1, 2, 0, 2];
    let expected: [u8; 7] = [250, 60, 20, 60, 140, 20, 140];

    // SAFETY: the foreign update borrows one fully initialized 7-byte record exclusively
    unsafe {
        let mut pool = [std::ptr::null_mut::<u8>(); 3];
        let mut live = [0, 1, 0];
        for slot in &mut pool {
            *slot = malloc(7).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(pool[1], 7);
        sweep(pool.as_mut_ptr(), live.as_ptr());
        assert!(pool[0].is_null() && !pool[1].is_null() && pool[2].is_null());
        palette(pool[1]);
        assert_eq!(pool[1].cast::<[u8; 7]>().read(), expected);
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

void palette(uint8_t *data) {
    // Resolve indexed colors through a brightness palette
    const uint8_t colors[] = {20, 60, 140, 250};
    for (size_t i = 0; i < 7; ++i) {
        if (data[i] >= sizeof colors) abort();
        data[i] = colors[data[i]];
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
