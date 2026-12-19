// The encoder returns an end cursor and the writer releases the original starting address

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t *encode(uint8_t *base);

int main(void) {
    const uint8_t input[] = {30, 60, 90, 210, 120, 60};
    const uint8_t expected[] = {60, 60, 60, 130, 130, 130};

    uint8_t *chunk = malloc(6 + 1);
    if (!chunk) abort();
    memcpy(chunk, input, 6);
    uint8_t *end = encode(chunk);
    if (end != chunk + 6) abort();
    *end = 0;
    if (memcmp(chunk, expected, 6) != 0) abort();
    free(chunk);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gray(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Replace each RGB pixel with its mean intensity in all channels
    for pixel in data.chunks_exact_mut(3) {
        let mean = pixel.iter().map(|&x| u16::from(x)).sum::<u16>() / 3;
        pixel.fill(mean as u8);
    }
}

/// # Safety
/// The caller lends an initialized 6-byte record plus one writable terminator byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn encode(base: *mut u8) -> *mut u8 {
    // SAFETY: the cursor stays within the supplied allocation
    unsafe {
        gray(base);
        base.add(6)
    }
}
*/
