//! Closing the handle clears the owner slot after the last update

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn close_packet(packet: *mut u8);
    fn close_handle(owner: *mut *mut u8);
}

/// # Safety
/// The slot owns one allocation and remains writable until the callback returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(owner: *mut *mut u8) {
    // SAFETY: the slot owns one allocation and remains writable until the callback returns
    unsafe { close_handle(owner) }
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
    unsafe { close_packet(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t **owner);

void close_handle(uint8_t **owner) {
    free(*owner);
    *owner = NULL;
}

void close_packet(uint8_t *packet) {
    uint8_t *alias = packet;
    *(volatile uint8_t *)alias = 12;
    route(&packet);
    if (packet) abort();
}
*/
