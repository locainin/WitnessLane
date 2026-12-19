//! The caller releases the returned pointer and its original alias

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

    // The C test owns the packet from here and performs the labeled operation
    unsafe { return_to_owner(packet) };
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

void return_to_owner(uint8_t *packet) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) {
        free(packet);
        exit(EXIT_FAILURE);
    }
    uint8_t *returned = route(packet);
    free(returned);
    // INTENTIONAL UB: both names refer to one allocation
    free(packet);
}
*/
