// An empty view returns null and leaves the original owner intact

#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *view = route(packet);
    if (view) abort();
    free(view);
    free(packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The first byte is a live initialized length
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the first byte is a live initialized length
    if unsafe { packet.read() } < 8 { std::ptr::null_mut() } else { packet }
}
*/
