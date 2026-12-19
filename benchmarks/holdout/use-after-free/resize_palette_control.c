// A foreign shrink returns the surviving prefix and retires the larger allocation

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void palette(uint8_t *base);
extern uint8_t *shrink(uint8_t *packet);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    uint8_t *packet = malloc(2 * 7);
    if (!packet) abort();
    memcpy(packet, input, 7);
    memset(packet + 7, 0xff, 7);
    uint8_t *prefix = shrink(packet);
    if (!prefix) {
        free(packet);
        abort();
    }
    palette(prefix);
    if (memcmp(prefix, expected, 7) != 0) abort();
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
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn palette(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Resolve indexed colors through a brightness palette
    let colors = [20, 60, 140, 250];
    for index in data {
        *index = colors[usize::from(*index)];
    }
}

/// # Safety
/// The caller passes the unique base of a malloc allocation at least 7 bytes long
#[unsafe(no_mangle)]
pub unsafe extern "C" fn shrink(packet: *mut u8) -> *mut u8 {
    // SAFETY: a nonzero size leaves the old owner with the caller on failure
    unsafe { realloc(packet.cast(), 7).cast() }
}
*/
