//! Exercises a failed nonzero realloc without ending the original generation
//! Reads and releases the original allocation after the failure

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_failed_realloc_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a fresh allocation
    let value = unsafe { malloc(16) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }
    // SAFETY: value names a live writable byte
    unsafe { value.write(59) };

    // SAFETY: value is a live base pointer and the requested size is nonzero
    let grown = unsafe { realloc(value.cast(), usize::MAX) }.cast::<u8>();
    if !grown.is_null() {
        // SAFETY: a successful realloc returns the new live base pointer
        unsafe { free(grown.cast()) };
        std::process::exit(3);
    }

    // SAFETY: a failed nonzero realloc leaves the original allocation live
    let observed = unsafe { lb_failed_realloc_probe(value) };
    // SAFETY: value remains live until the following free
    let correct = observed == 59 && unsafe { *value } == 59;
    // SAFETY: value remains the unique live malloc base pointer
    unsafe { free(value.cast()) };
    if !correct {
        std::process::exit(4);
    }
}

// C code
/*
#include <stdint.h>

uint32_t lb_failed_realloc_probe(uint8_t *value) {
    // The host retains this allocation after realloc fails
    return (uint32_t)*(volatile uint8_t *)value;
}
*/
