// The C caller reads the first byte after Rust delegates cleanup to C

#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
}

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    route(packet);
    // INTENTIONAL UB: the callback or owner ended the buffer lifetime
    (void)*(volatile uint8_t *)packet;
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn retire(packet: *mut u8);
}

/// # Safety
/// The caller transfers the live allocation to the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: the caller transfers the live allocation to the callback
    unsafe { retire(packet) }
}
*/
