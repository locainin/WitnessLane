//! Release one allocation through its alias exactly once

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_double_touch(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: the successful allocation contains one byte
    let primary = unsafe { malloc(size_of::<u8>()) }.cast::<u8>();
    if primary.is_null() {
        std::process::exit(2);
    }

    // SAFETY: primary names live writable storage
    unsafe { primary.write(0x68) };
    let release_alias = primary;
    // SAFETY: C receives a live exclusive borrow before the release
    let touched = unsafe { lb_double_touch(primary) };
    // SAFETY: the alias names the only live malloc base
    unsafe { free(release_alias.cast()) };
    assert_ne!(touched, 0);
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t lb_double_touch(uint8_t *value) {
    if (value == 0) return 0;

    // The host calls this only while the allocation is live
    uint8_t current = *(volatile uint8_t *)value;
    uint8_t updated = (uint8_t)(current * UINT8_C(17) + UINT8_C(29));
    *(volatile uint8_t *)value = updated;
    return (uint32_t)updated;
}
*/
