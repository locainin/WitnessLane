//! The payload starts at an aligned offset after a header and C frees the cursor

unsafe extern "C" {
    fn malloc(size: usize) -> *mut std::ffi::c_void;
    fn release_payload(packet: *mut u8);
}

/// # Safety
/// The caller supplies 32 live bytes and a header length of seven
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the caller supplies 32 live bytes and a header length of seven
    unsafe { packet.add((packet.read() as usize + 1) * 2) }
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
    unsafe { release_payload(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern uint8_t *route(uint8_t *packet);

static void stop_after_rejection(int code) {
    (void)code;
    // Leave the failed allocator operation in the recording
    _Exit(EXIT_SUCCESS);
}

void release_payload(uint8_t *packet) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) {
        free(packet);
        exit(EXIT_FAILURE);
    }
    uint8_t *cursor = route(packet);
    // INTENTIONAL UB: only the original allocation base may be freed
    free(cursor);
}
*/
