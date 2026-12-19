//! A queued read runs after ownership passes to the Rust cleanup path

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn process_queue(packet: *mut u8);
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// The caller transfers a live libc allocation to Rust
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: the caller transfers a live libc allocation to Rust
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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { process_queue(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);
static uint8_t *queued;

static void drain(void) {
    (void)*(volatile uint8_t *)queued;
    queued = NULL;
}

void process_queue(uint8_t *packet) {
    queued = packet + 7;
    route(packet);
    // INTENTIONAL UB: the callback or owner ended the buffer lifetime
    drain();
}
*/
