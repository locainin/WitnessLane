// A queued read runs after ownership passes to the Rust cleanup path

#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);
static uint8_t *queued;

static void drain(void) {
    (void)*(volatile uint8_t *)queued;
    queued = NULL;
}

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    queued = packet + 7;
    route(packet);
    // INTENTIONAL UB: the callback or owner ended the buffer lifetime
    drain();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// The caller transfers a live libc allocation to Rust
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: the caller transfers a live libc allocation to Rust
    unsafe { free(packet.cast()) }
}
*/
