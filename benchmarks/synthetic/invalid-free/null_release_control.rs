//! Selects null or one live allocation through a foreign-derived branch
//! Frees null first and then releases the live base exactly once

use core::ffi::c_void;
use core::ptr;

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_null_release_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: calloc returns null or a fresh zeroed allocation
    let value = unsafe { calloc(16, 1) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }

    // SAFETY: the first byte is live and writable
    unsafe { value.write(0x73) };
    // SAFETY: C reads only the initialized first byte
    let token = unsafe { lb_null_release_probe(value) };
    let selected = if token == 0x73 {
        ptr::null_mut()
    } else {
        value
    };

    // SAFETY: free accepts null and performs no release for it
    unsafe { free(selected.cast()) };
    // SAFETY: value remains the unique live allocation base
    unsafe { free(value.cast()) };
    println!("null-token={token}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_null_release_probe(uint8_t *value) {
    // The host keeps this byte live throughout the synchronous call
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
