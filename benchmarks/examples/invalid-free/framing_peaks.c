// The writer passes the returned terminator cursor to the allocator

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t *encode(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 7, 2, 4, 4, 1, 6, 0};
    const uint8_t expected[] = {0, 1, 0, 0, 0, 0, 1, 0};

    uint8_t *chunk = malloc(8 + 1);
    if (!chunk) abort();
    memcpy(chunk, input, 8);
    uint8_t *end = encode(chunk);
    if (end != chunk + 8) abort();
    *end = 0;
    if (memcmp(chunk, expected, 8) != 0) abort();
    // INTENTIONAL UB: the final byte is inside the chunk and is not its base
    free(end);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peaks(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mark strict local maxima, excluding the endpoints
    let original = *data;
    data.fill(0);
    for (i, window) in original.windows(3).enumerate() {
        data[i + 1] = u8::from(window[1] > window[0] && window[1] > window[2]);
    }
}

/// # Safety
/// The caller lends an initialized 8-byte record plus one writable terminator byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn encode(base: *mut u8) -> *mut u8 {
    // SAFETY: the cursor stays within the supplied allocation
    unsafe {
        peaks(base);
        base.add(8)
    }
}
*/
