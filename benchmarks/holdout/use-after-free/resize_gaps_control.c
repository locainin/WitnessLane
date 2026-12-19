// A foreign shrink returns the surviving prefix and retires the larger allocation

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gaps(uint8_t *base);
extern uint8_t *shrink(uint8_t *packet);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    uint8_t *packet = malloc(2 * 8);
    if (!packet) abort();
    memcpy(packet, input, 8);
    memset(packet + 8, 0xff, 8);
    uint8_t *prefix = shrink(packet);
    if (!prefix) {
        free(packet);
        abort();
    }
    gaps(prefix);
    if (memcmp(prefix, expected, 8) != 0) abort();
    free(prefix);
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn realloc(base: *mut c_void, size: usize) -> *mut c_void;
}

/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gaps(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Interpolate isolated missing readings between known neighbors
    for i in 1..data.len() - 1 {
        if data[i] == 0 {
            data[i] = data[i - 1].midpoint(data[i + 1]);
        }
    }
}

/// # Safety
/// The caller passes the unique base of a malloc allocation at least 8 bytes long
#[unsafe(no_mangle)]
pub unsafe extern "C" fn shrink(packet: *mut u8) -> *mut u8 {
    // SAFETY: a nonzero size leaves the old owner with the caller on failure
    unsafe { realloc(packet.cast(), 8).cast() }
}
*/
