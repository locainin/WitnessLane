//! Passes a released aligned allocation to a wide C access
//! Uses a typed Rust store so the base alignment check is visible

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_wide_probe(value: *mut u64) -> u64;
}

fn main() {
    // SAFETY: malloc returns null or storage aligned for u64
    let value = unsafe { malloc(size_of::<u64>()) }.cast::<u64>();
    if value.is_null() {
        std::process::exit(2);
    }

    // SAFETY: the allocation contains one aligned writable u64
    unsafe { *value = 0x1234_5678_9abc_def0 };
    // SAFETY: value is the unique live malloc base pointer
    unsafe { free(value.cast()) };

    // SAFETY: intentionally violated to exercise the foreign use after free
    let stale = unsafe { lb_wide_probe(value) };
    println!("stale={stale}");
}

// C code
/*
#include <stdint.h>

uint64_t lb_wide_probe(uint64_t *value) {
    // INTENTIONAL UB: the host has already released this aligned word
    return *(volatile uint64_t *)value;
}
*/
