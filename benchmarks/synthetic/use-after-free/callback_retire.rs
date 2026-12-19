//! The C caller reads the first byte after Rust delegates cleanup to C

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn read_header(packet: *mut u8);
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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { read_header(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
}

void read_header(uint8_t *packet) {
    route(packet);
    // INTENTIONAL UB: the callback or owner ended the buffer lifetime
    (void)*(volatile uint8_t *)packet;
}
*/
