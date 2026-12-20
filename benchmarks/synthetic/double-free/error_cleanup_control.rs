//! An error return leaves cleanup to one owner

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn submit_packet(packet: *mut u8);
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// The rejected packet is a live libc allocation owned by Rust
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> i32 {
    // SAFETY: the rejected packet is a live libc allocation owned by Rust
    unsafe { free(packet.cast()) };
    -1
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
    unsafe { submit_packet(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern int route(uint8_t *packet);

void submit_packet(uint8_t *packet) {
    int status = route(packet);
    if (status == 0) free(packet);
}
*/
