//! An error return causes cleanup by both languages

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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { submit_packet(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern int route(uint8_t *packet);

static void stop_after_rejection(int code) {
    (void)code;
    // Leave the failed allocator operation in the recording
    _Exit(EXIT_SUCCESS);
}

void submit_packet(uint8_t *packet) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) {
        free(packet);
        exit(EXIT_FAILURE);
    }
    int status = route(packet);
    // INTENTIONAL UB: Rust already freed the rejected packet
    if (status != 0) free(packet);
}
*/
