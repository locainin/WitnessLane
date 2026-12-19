//! A cleanup batch contains two aliases of the first owner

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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { release_batch(packet) };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern void route(uint8_t *packet);

static void stop_after_rejection(int code) {
    (void)code;
    // Leave the failed allocator operation in the recording
    _Exit(EXIT_SUCCESS);
}

void release_batch(uint8_t *packet) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) {
        free(packet);
        exit(EXIT_FAILURE);
    }
    // INTENTIONAL UB: the second batch entry repeats the first release
    uint8_t *batch[] = {packet, packet};
    for (int i = 0; i < 2; ++i) route(batch[i]);
}
*/
