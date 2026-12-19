// Only the last of three independent claims releases the shared result

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rotation(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    uint8_t *result = malloc(5);
    if (!result) abort();
    memcpy(result, input, 5);
    rotation(result);
    size_t claims = 3;
    uint8_t *readers[] = {result, result, result};
    for (size_t i = 0; i < 3; ++i) {
        if (memcmp(readers[i], expected, 5) != 0) abort();
        if (--claims == 0) free(readers[i]);
    }
    if (claims) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rotation(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Advance the duty roster by one shift
    data.rotate_left(1);
}
*/
