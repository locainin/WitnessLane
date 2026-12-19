//! C exchanges the active cache entry with the pending one before eviction

use std::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(base: *mut c_void);
    fn promote(active: *mut *mut u8, pending: *mut *mut u8);
}

fn main() {
    // SAFETY: the two slots contain distinct live owners and C only exchanges them
    unsafe {
        let mut active = malloc(1).cast::<u8>();
        let mut pending = malloc(1).cast::<u8>();
        assert!(!active.is_null() && !pending.is_null());
        active.write(4);
        pending.write(9);
        promote(&raw mut active, &raw mut pending);

        // Cleanup follows the new locations of the owners
        assert_eq!(pending.read(), 4);
        assert_eq!(active.read(), 9);
        free(pending.cast());
        free(active.cast());
    }
}

// C code
/*
#include <stdint.h>

void promote(uint8_t **active, uint8_t **pending) {
    uint8_t *evicted = *active;
    *active = *pending;
    *pending = evicted;
}
*/
