//! Release only the new generation after a successful realloc

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_realloc_release_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let value = unsafe { malloc(64) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }
    // SAFETY: value names a live writable byte
    unsafe { value.write(71) };

    // SAFETY: C reads the live byte
    let live = unsafe { lb_realloc_release_probe(value) };
    if live != 71 {
        // SAFETY: value remains the unique live base pointer
        unsafe { free(value.cast()) };
        std::process::exit(3);
    }

    // SAFETY: value is a live base pointer and the new size is nonzero
    let grown = unsafe { realloc(value.cast(), 2 * 1024 * 1024) }.cast::<u8>();
    if grown.is_null() {
        // SAFETY: a failed nonzero realloc leaves value live
        unsafe { free(value.cast()) };
        std::process::exit(4);
    }

    // SAFETY: only the successful realloc result remains live
    unsafe { free(grown.cast()) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t lb_realloc_release_probe(uint8_t *value) {
    // The original allocation remains live during this call
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
