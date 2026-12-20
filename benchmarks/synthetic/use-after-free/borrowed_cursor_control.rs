//! Rust returns a cursor that C updates before freeing the packet

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn update_field(packet: *mut u8);
}

/// # Safety
/// The first byte is an initialized index inside the allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the first byte is an initialized index inside the allocation
    unsafe { packet.add(packet.read() as usize) }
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
    unsafe { update_field(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

void update_field(uint8_t *packet) {
    uint8_t *cursor = route(packet);
    if (cursor != packet + 7) abort();
    *(volatile uint8_t *)cursor = 16;
    free(packet);
}
*/
