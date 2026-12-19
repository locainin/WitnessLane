// A cleanup batch contains two unique owners

#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *other = calloc(1, 32);
    if (!other) abort();
    uint8_t *batch[] = {packet, other};
    for (int i = 0; i < 2; ++i) route(batch[i]);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// Each batch item must own a distinct live libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: each batch item must own a distinct live libc allocation
    unsafe { free(packet.cast()) }
}
*/
