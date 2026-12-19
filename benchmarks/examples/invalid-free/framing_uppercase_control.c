// The encoder returns an end cursor and the writer releases the original starting address

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern uint8_t *encode(uint8_t *base);

int main(void) {
    const uint8_t input[] = {97, 98, 47, 88, 55, 122};
    const uint8_t expected[] = {65, 66, 47, 88, 55, 90};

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
pub unsafe extern "C" fn uppercase(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize lowercase letters while preserving digits and separators
    data.make_ascii_uppercase();
}

/// # Safety
/// The caller lends an initialized 6-byte record plus one writable terminator byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn encode(base: *mut u8) -> *mut u8 {
    // SAFETY: the cursor stays within the supplied allocation
    unsafe {
        uppercase(base);
        base.add(6)
    }
}
*/
