// Unconditional cleanup also releases scratch space on the stack

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void uppercase(uint8_t *base);

int main(void) {
    const uint8_t input[] = {97, 98, 47, 88, 55, 122};
    const uint8_t expected[] = {65, 66, 47, 88, 55, 90};

    uint8_t local[6];
    for (size_t capacity = 6 - 1; capacity <= 6; ++capacity) {
        uint8_t *buffer = capacity < 6 ? malloc(6) : local;
        if (!buffer) abort();
        memcpy(buffer, input, 6);
        uppercase(buffer);
        if (memcmp(buffer, expected, 6) != 0) abort();
        // INTENTIONAL UB: the second record fits in local storage
        free(buffer);
    }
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
*/
