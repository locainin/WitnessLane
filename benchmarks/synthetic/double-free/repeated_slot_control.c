// The second request finds a cleared owner slot

#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t **slot);

void dispose(uint8_t **slot) {
    if (!*slot) return;
    free(*slot);
    *slot = NULL;
}

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    route(&packet);
    route(&packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn dispose(slot: *mut *mut u8);
}

/// # Safety
/// The caller keeps the slot live while C performs cleanup
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(slot: *mut *mut u8) {
    // SAFETY: the caller keeps the slot live while C performs cleanup
    unsafe { dispose(slot) }
}
*/
