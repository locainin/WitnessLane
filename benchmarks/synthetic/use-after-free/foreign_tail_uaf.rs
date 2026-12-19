//! Uses a direct synchronous C read while the allocation is live
//! Places the stale access in the allocating Rust host after release
//! Uses the tracked libc allocator rather than Rust global allocation

use core::ffi::c_void;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn lb_uaf_probe(value: *mut u8) -> u32;
}

fn main() {
    // SAFETY: the successful allocation provides room for one byte
    let records = unsafe { malloc(size_of::<u8>()) }.cast::<u8>();
    if records.is_null() {
        std::process::exit(2);
    }

    // SAFETY: records names one live writable byte
    unsafe { records.write(19) };

    // SAFETY: the foreign call borrows a live aligned value
    let live = unsafe { lb_uaf_probe(records) };
    // SAFETY: this is the unique base pointer returned by malloc
    unsafe { free(records.cast()) };

    // INTENTIONAL UB: the completed release precedes this host read
    let stale = unsafe { *records };
    println!("live={live} stale={stale}");
}

// C code
/*
#include <stdint.h>

uint32_t lb_uaf_probe(uint8_t *value) {
    if (value == 0) return 0;

    // The host calls this only while the allocation is live
    return (uint32_t)*(volatile uint8_t *)value ^ UINT32_C(0x6d13a57b);
}
*/
