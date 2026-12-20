//! Keeps an old alias across a successful nonzero realloc
//! Reads that alias after the allocation generation changes

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_realloc_noise(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let value = unsafe { malloc(64) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }

    // SAFETY: value names live writable storage
    unsafe { value.write(29) };
    let old_alias = value;
    // SAFETY: C reads the live byte before realloc
    let live = unsafe { lb_realloc_noise(value) };

    // SAFETY: value is a live base pointer and the new size is nonzero
    let grown = unsafe { realloc(value.cast(), 2 * 1024 * 1024) }.cast::<u8>();
    if grown.is_null() {
        // SAFETY: a failed nonzero realloc leaves value live
        unsafe { free(value.cast()) };
        std::process::exit(3);
    }

    // SAFETY: intentionally violated because realloc ended the old generation
    let stale = unsafe { *old_alias };
    // SAFETY: grown is the base pointer returned by the successful realloc
    unsafe { free(grown.cast()) };
    println!("live={live} stale={stale}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_realloc_noise(uint8_t *value) {
    // The host calls only before the original generation ends
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
