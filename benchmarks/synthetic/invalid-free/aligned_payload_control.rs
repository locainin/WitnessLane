//! The payload starts at an aligned offset after a header and C recovers the base

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn release_payload(packet: *mut u8);
}

/// # Safety
/// The caller supplies 32 live bytes and a header length of seven
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the caller supplies 32 live bytes and a header length of seven
    unsafe { packet.add((packet.read() as usize + 1) * 2) }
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
    unsafe { release_payload(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

void release_payload(uint8_t *packet) {
    uint8_t *cursor = route(packet);
    if (cursor != packet + 16) abort();
    free(cursor - 16);
}
*/
