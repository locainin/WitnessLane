//! The consumer reads a field through a cached pointer after cleanup

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn consume_field(packet: *mut u8);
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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { consume_field(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

void consume_field(uint8_t *packet) {
    uint8_t *field = route(packet);
    free(packet);
    // INTENTIONAL UB: only the pointer was cached
    (void)*(volatile uint8_t *)field;
}
*/
