// The consumer reads a field through a cached pointer after cleanup

#include <stdint.h>
#include <stdlib.h>

extern uint8_t *route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *field = route(packet);
    free(packet);
    // INTENTIONAL UB: only the pointer was cached
    (void)*(volatile uint8_t *)field;
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The first byte is an initialized index inside the allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the first byte is an initialized index inside the allocation
    unsafe { packet.add(packet.read() as usize) }
}
*/
