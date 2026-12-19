// The caller uses only the returned pointer

#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

int main(void) {
    uint8_t *packet = calloc(1, 32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *returned = route(packet);
    free(returned);
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn route(packet: *mut u8) -> *mut u8 {
    packet
}
*/
