//! The copied header survives the callback that releases its backing packet

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn consume_header(packet: *mut u8);
    fn retire(packet: *mut u8);
}

/// # Safety
/// The caller transfers an initialized packet to the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> u8 {
    // SAFETY: the caller transfers an initialized packet to the callback
    let header = unsafe { packet.read() };
    unsafe { retire(packet) };
    header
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
    unsafe { consume_header(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
}

void consume_header(uint8_t *packet) {
    if (route(packet) != 7) abort();
}
*/
