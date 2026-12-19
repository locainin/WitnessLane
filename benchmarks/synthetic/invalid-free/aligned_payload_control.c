// The payload starts at an aligned offset after a header and C recovers the base

#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *cursor = route(packet);
    free(cursor - 16);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies 32 live bytes and a header length of seven
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the caller supplies 32 live bytes and a header length of seven
    unsafe { packet.add((packet.read() as usize + 1) * 2) }
}
*/
