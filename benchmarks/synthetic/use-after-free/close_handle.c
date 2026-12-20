// Closing the handle clears the owner slot while an alias remains in use

#include <stdint.h>
#include <stdlib.h>

extern void route(uint8_t **owner);

void close_handle(uint8_t **owner) {
    free(*owner);
    *owner = NULL;
}

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *alias = packet;
    route(&packet);
    // INTENTIONAL UB: the callback or owner ended the buffer lifetime
    *(volatile uint8_t *)alias = 12;
    if (packet) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn close_handle(owner: *mut *mut u8);
}

/// # Safety
/// The slot owns one allocation and remains writable until the callback returns
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(owner: *mut *mut u8) {
    // SAFETY: the slot owns one allocation and remains writable until the callback returns
    unsafe { close_handle(owner) }
}
*/
