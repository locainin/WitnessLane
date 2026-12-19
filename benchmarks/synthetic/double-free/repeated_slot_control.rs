//! The second request finds a cleared owner slot

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn clear_twice(packet: *mut u8);
    fn dispose(slot: *mut *mut u8);
}

/// # Safety
/// The caller keeps the slot live while C performs cleanup
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(slot: *mut *mut u8) {
    // SAFETY: the caller keeps the slot live while C performs cleanup
    unsafe { dispose(slot) }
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
    unsafe { clear_twice(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t **slot);

void dispose(uint8_t **slot) {
    if (!*slot) return;
    free(*slot);
    *slot = NULL;
}

void clear_twice(uint8_t *packet) {
    route(&packet);
    if (packet != NULL) abort();
    route(&packet);
}
*/
