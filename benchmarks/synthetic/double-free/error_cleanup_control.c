// An error return leaves cleanup to one owner

#include <stdint.h>
#include <stdlib.h>

extern int route(uint8_t *packet);

int main(void) {
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    int status = route(packet);
    if (status == 0) free(packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// The rejected packet is a live libc allocation owned by Rust
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> i32 {
    // SAFETY: the rejected packet is a live libc allocation owned by Rust
    unsafe { free(packet.cast()) };
    -1
}
*/
