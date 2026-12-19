//! Hides a stale host read behind a branch-selected local alias
//! Adds a bounded volatile access prelude while the generation is live
//! Keeps the fault inside one direct synchronous C call

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_late_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: the successful allocation contains one byte
    let value = unsafe { malloc(size_of::<u8>()) }.cast::<u8>();
    if value.is_null() {
        std::process::exit(2);
    }

    // The unrolled prelude avoids ambiguous loop allocation generations
    // SAFETY: value remains live and exclusively accessed throughout this block
    unsafe {
        *value = 0x51;
        *value = (*value).rotate_left(3) ^ 0x9e;
        *value = (*value).rotate_left(5) ^ 0x10;
        *value = (*value).rotate_left(7) ^ 0x6e;
        *value = (*value).rotate_left(3) ^ 0x94;
        *value = (*value).rotate_left(5) ^ 0xda;
        *value = (*value).rotate_left(7) ^ 0xa2;
        *value = (*value).rotate_left(3) ^ 0x9f;
        *value = (*value).rotate_left(5) ^ 0xc1;
        *value = (*value).rotate_left(7) ^ 0x91;
        *value = (*value).rotate_left(3) ^ 0xd6;
        *value = (*value).rotate_left(5) ^ 0x8c;
        *value = (*value).rotate_left(7) ^ 0xdb;
    }
    // SAFETY: the same allocation remains live through this final prelude read
    let digest = unsafe { *value };

    // The branch selects this generation or null without pointer arithmetic
    let selected = if std::env::args_os().next().is_some() {
        value
    } else {
        core::ptr::null_mut()
    };

    // SAFETY: C receives the selected live generation or null
    let foreign = unsafe { lb_late_probe(selected) };
    // SAFETY: value is the unique base pointer returned by malloc
    unsafe { free(value.cast()) };
    // INTENTIONAL UB: the ordinary branch retains the released generation
    let observed = unsafe { *selected };
    println!("digest={digest} foreign={foreign} observed={observed}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_late_probe(uint8_t *value) {
    if (value == 0) return 0;

    // The host calls this while the selected pointer remains live
    return (uint32_t)*(volatile uint8_t *)value ^ UINT32_C(0xd6e8feb8);
}
*/
