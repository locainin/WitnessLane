//! Exercises three valid libc allocation generations in one mixed run
//! Covers malloc, calloc, and nonzero realloc without stale aliases
//! Frees every surviving generation exactly once at its base pointer

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn calloc(count: usize, size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_generation_mix(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: malloc returns null or a live base pointer
    let first = unsafe { malloc(8) }.cast::<u8>();
    if first.is_null() {
        std::process::exit(2);
    }
    // SAFETY: first exposes at least one live byte
    unsafe { first.write(5) };
    // SAFETY: C borrows one live byte for this call only
    let first_result = unsafe { lb_generation_mix(first) };
    // SAFETY: first remains the unique live malloc base pointer
    unsafe { free(first.cast()) };

    // SAFETY: calloc returns null or a zeroed live base pointer
    let second = unsafe { calloc(8, 1) }.cast::<u8>();
    if second.is_null() {
        std::process::exit(3);
    }
    // SAFETY: second exposes at least one live byte
    unsafe { second.write(11) };
    // SAFETY: C borrows one live byte for this call only
    let second_result = unsafe { lb_generation_mix(second) };

    // SAFETY: second is a live base pointer and the requested size is nonzero
    let grown = unsafe { realloc(second.cast(), 32) }.cast::<u8>();
    if grown.is_null() {
        // SAFETY: a failed nonzero realloc leaves second live
        unsafe { free(second.cast()) };
        std::process::exit(4);
    }

    // SAFETY: grown contains 32 live bytes after successful realloc
    unsafe { grown.add(17).write(27) };
    // SAFETY: C borrows the first live byte for this call only
    let third_result = unsafe { lb_generation_mix(grown) };
    // SAFETY: grown is the unique base pointer of the surviving generation
    unsafe { free(grown.cast()) };

    println!("generations={first_result},{second_result},{third_result}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_generation_mix(uint8_t *value) {
    if (value == 0) return 0;

    // The caller retains a live exclusive byte during this function
    uint8_t updated = (uint8_t)(*(volatile uint8_t *)value * UINT8_C(7) + UINT8_C(3));
    *(volatile uint8_t *)value = updated;
    return (uint32_t)updated;
}
*/
