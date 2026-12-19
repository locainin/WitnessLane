// The copied header survives the callback that releases its backing packet

#include <stdint.h>
#include <stdlib.h>

extern uint8_t route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
}

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    if (route(packet) != 7) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn retire(packet: *mut u8);
}

/// # Safety
/// The caller transfers an initialized packet to the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> u8 {
    // SAFETY: the caller transfers an initialized packet to the callback
    let header = unsafe { packet.read() };
    unsafe { retire(packet) };
    header
}
*/
