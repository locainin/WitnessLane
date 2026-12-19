//! Passes a released allocation to a synchronous C callee
//! Places the stale access in the foreign unit

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_foreign_uaf(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let value = unsafe { malloc(1) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }

    // SAFETY: value names one live writable byte
    unsafe { value.write(41) };
    // SAFETY: value is the unique live malloc base pointer
    unsafe { free(value.cast()) };

    // SAFETY: intentionally violated to exercise the foreign use after free
    let stale = unsafe { lb_foreign_uaf(value) };
    println!("stale={stale}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_foreign_uaf(uint8_t *value) {
    // INTENTIONAL UB: the host has already released this byte
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
