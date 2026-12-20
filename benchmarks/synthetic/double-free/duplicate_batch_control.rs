//! A cleanup batch contains two unique owners

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn release_batch(packet: *mut u8);
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// Each batch item must own a distinct live libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: each batch item must own a distinct live libc allocation
    unsafe { free(packet.cast()) }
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
    unsafe { release_batch(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);

void release_batch(uint8_t *packet) {
    uint8_t *other = calloc(1, 32);
    if (!other) abort();
    uint8_t *batch[] = {packet, other};
    for (int i = 0; i < 2; ++i) route(batch[i]);
}
*/
