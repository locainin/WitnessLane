//! The index returned by Rust selects a record released by the owner

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn read_record(packet: *mut u8);
}

/// # Safety
/// The first packet byte is live and initialized
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> u32 {
    // SAFETY: the first packet byte is live and initialized
    unsafe { u32::from(packet.read() > 10) }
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
    unsafe { read_record(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint32_t route(uint8_t *packet);

void read_record(uint8_t *packet) {
    uint8_t *other = calloc(1, 32);
    if (!other) abort();
    uint8_t *records[] = {packet, other};
    uint32_t index = route(packet);
    free(packet);
    // INTENTIONAL UB: the selected record was released
    (void)*(volatile uint8_t *)records[index];
    free(other);
}
*/
