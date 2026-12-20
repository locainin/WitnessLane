// The index returned by Rust selects the remaining live record

#include <stdint.h>
#include <stdlib.h>

extern uint32_t route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *other = calloc(1, 32);
    if (!other) abort();
    uint8_t *records[] = {packet, other};
    uint32_t index = route(packet);
    free(other);
    (void)*(volatile uint8_t *)records[index];
    free(packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The first packet byte is live and initialized
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> u32 {
    // SAFETY: the first packet byte is live and initialized
    unsafe { u32::from(packet.read() > 10) }
}
*/
