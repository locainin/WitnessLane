//! A saved interpolation result outlives its mark in the allocation pool

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn gaps(base: *mut u8);
    fn sweep(pool: *mut *mut u8, live: *const u8);
}

fn main() {
    let input: [u8; 8] = [15, 0, 23, 17, 0, 9, 0, 41];
    let expected: [u8; 8] = [15, 19, 23, 17, 13, 9, 25, 41];

    // SAFETY: the foreign update borrows one fully initialized 8-byte record exclusively
    unsafe {
        let mut pool = [std::ptr::null_mut::<u8>(); 3];
        let mut live = [0, 1, 0];
        for slot in &mut pool {
            *slot = malloc(8).cast();
            assert!(!slot.is_null());
        }
        input.as_ptr().copy_to_nonoverlapping(pool[1], 8);
        sweep(pool.as_mut_ptr(), live.as_ptr());
        assert!(pool[0].is_null() && !pool[1].is_null() && pool[2].is_null());
        gaps(pool[1]);
        assert_eq!(pool[1].cast::<[u8; 8]>().read(), expected);
        let interpolated = pool[1].add(1);
        live[1] = 0;
        sweep(pool.as_mut_ptr(), live.as_ptr());
        assert!(pool[1].is_null());
        // INTENTIONAL UB: clearing the mark allowed the second sweep to release the record
        std::hint::black_box(interpolated.read());
    }
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void gaps(uint8_t *data) {
    // Interpolate isolated missing readings between known neighbors
    for (size_t i = 1; i < 8 - 1; ++i)
        if (!data[i]) data[i] = (data[i - 1] + data[i + 1]) / 2;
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
