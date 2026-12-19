//! Cleanup is delegated once

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn delegate_cleanup(packet: *mut u8);
    fn retire(packet: *mut u8);
}

/// # Safety
/// The caller transfers the live allocation to the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: the caller transfers the live allocation to the callback
    unsafe { retire(packet) }
}

fn main() {
    // SAFETY: both initialized bytes are inside the 32-byte libc allocation
    let packet = unsafe { malloc(32) }.cast::<u8>();
    assert!(!packet.is_null());
    unsafe {
        packet.write(7);
        packet.add(7).write(35);
    }

    // SAFETY: C consumes the allocation and Rust never uses it again
    unsafe { delegate_cleanup(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
}

void delegate_cleanup(uint8_t *packet) {
    route(packet);
}
*/
