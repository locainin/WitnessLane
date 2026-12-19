// A foreign shrink returns the surviving prefix and retires the larger allocation

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void transpose(uint8_t *base);
extern uint8_t *shrink(uint8_t *packet);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    uint8_t *packet = malloc(2 * 9);
    if (!packet) abort();
    memcpy(packet, input, 9);
    memset(packet + 9, 0xff, 9);
    uint8_t *prefix = shrink(packet);
    if (!prefix) {
        free(packet);
        abort();
    }
    transpose(prefix);
    if (memcmp(prefix, expected, 9) != 0) abort();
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
/// The caller grants exclusive access to 9 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpose(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 9]>() };
    // Transpose the square tile across its main diagonal
    for i in 0..3 {
        for j in 0..i {
            data.swap(3 * i + j, 3 * j + i);
        }
    }
}

/// # Safety
/// The caller passes the unique base of a malloc allocation at least 9 bytes long
#[unsafe(no_mangle)]
pub unsafe extern "C" fn shrink(packet: *mut u8) -> *mut u8 {
    // SAFETY: a nonzero size leaves the old owner with the caller on failure
    unsafe { realloc(packet.cast(), 9).cast() }
}
*/
