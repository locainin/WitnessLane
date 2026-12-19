//! An empty view returns null and leaves the original owner intact

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn release_view(packet: *mut u8);
}

/// # Safety
/// The first byte is a live initialized length
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the first byte is a live initialized length
    if unsafe { packet.read() } < 8 {
        std::ptr::null_mut()
    } else {
        packet
    }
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
    unsafe { release_view(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

void release_view(uint8_t *packet) {
    uint8_t *view = route(packet);
    if (view) abort();
    free(view);
    free(packet);
}
*/
