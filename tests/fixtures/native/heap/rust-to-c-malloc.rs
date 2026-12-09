use core::ffi::{c_char, c_int, c_void};

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(number: *mut c_void);
    fn getenv(name: *const c_char) -> *mut c_char;
    fn strcmp(left: *const c_char, right: *const c_char) -> c_int;
    fn qualify_shift(number: *mut u16) -> u32;
}

fn main() {
    // SAFETY: the key is NUL-terminated and getenv retains ownership of its result
    let fault = unsafe { getenv(c"WL_HEAP_FAULT".as_ptr()) };
    // SAFETY: each compared literal is NUL-terminated and fault is null or process-owned
    let mode = unsafe {
        if fault.is_null() {
            None
        } else if strcmp(fault, c"uaf".as_ptr()) == 0 {
            Some("uaf")
        } else if strcmp(fault, c"double-free".as_ptr()) == 0 {
            Some("double-free")
        } else if strcmp(fault, c"invalid-free".as_ptr()) == 0 {
            Some("invalid-free")
        } else {
            None
        }
    };

    // SAFETY: malloc is called with a nonzero size and the result is checked
    let number = unsafe { malloc(8).cast::<u16>() };
    if number.is_null() {
        std::process::exit(2);
    }

    // Initialize the allocation before either path lends it to C
    unsafe { *number = 41 };
    let uaf = mode == Some("uaf");
    let repeated = mode == Some("double-free");
    let interior = mode == Some("invalid-free");
    let mut correct = false;
    // Both orders execute the same foreign access and release sites
    for phase in 0..2 {
        if phase == if uaf { 0 } else { 1 } {
            let releases = if repeated { 2 } else { 1 };
            for _ in 0..releases {
                // INTENTIONAL UB: fault modes use a released or interior pointer
                unsafe { free(number.cast::<u8>().add(usize::from(interior)).cast()) };
            }
        } else {
            // INTENTIONAL UB: the UAF mode lends an allocation after release
            let result = unsafe { qualify_shift(number) };
            correct = result == 44;
        }
    }
    if uaf || repeated || interior {
        return;
    }

    println!(
        "{}",
        if correct {
            "rust-c=44"
        } else {
            "rust-c=unexpected"
        }
    );
    if !correct {
        std::process::exit(1);
    }
}

/* C
#include <stdint.h>

uint32_t qualify_shift(uint16_t *number) {
    // The borrowed value stays within the live allocation
    uint16_t value = *number;
    *number = (uint16_t)((value + 6U) ^ 3U);
    return *number;
}
END C */
