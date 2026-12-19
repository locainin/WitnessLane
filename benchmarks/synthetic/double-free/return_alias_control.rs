//! The caller uses only the returned pointer

unsafe extern "C" {
    fn calloc(count: usize, size: usize) -> *mut std::ffi::c_void;
    fn return_to_owner(packet: *mut u8);
}

#[unsafe(no_mangle)]
pub extern "C" fn route(packet: *mut u8) -> *mut u8 {
    packet
}

fn main() {
    // SAFETY: both initialized bytes are inside the 32-byte libc allocation
    let packet = unsafe { calloc(1, 32) }.cast::<u8>();
    assert!(!packet.is_null());
    unsafe {
        packet.write(7);
        packet.add(7).write(35);
    }

    // SAFETY: C consumes the allocation and Rust never uses it again
    unsafe { return_to_owner(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

void return_to_owner(uint8_t *packet) {
    uint8_t *returned = route(packet);
    if (returned != packet) abort();
    free(returned);
}
*/
