//! The second request reads an uncleared owner slot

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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { clear_twice(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern void route(uint8_t **slot);

void dispose(uint8_t **slot) {
    if (!*slot) return;
    free(*slot);
}

static void stop_after_rejection(int code) {
    (void)code;
    // Leave the failed allocator operation in the recording
    _Exit(EXIT_SUCCESS);
}

void clear_twice(uint8_t *packet) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) {
        free(packet);
        exit(EXIT_FAILURE);
    }
    route(&packet);
    // INTENTIONAL UB: the slot still contains a released pointer
    route(&packet);
}
*/
