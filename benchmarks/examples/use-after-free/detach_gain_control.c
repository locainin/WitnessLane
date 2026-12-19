// The child is detached before the parent and its remaining children are destroyed

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gain(uint8_t *base);

int main(void) {
    const uint8_t input[] = {0, 3, 127, 128, 177, 250};
    const uint8_t expected[] = {0, 6, 254, 255, 255, 255};

    uint8_t **children = calloc(2, sizeof *children);
    if (!children) abort();
    for (size_t i = 0; i < 2; ++i) {
        children[i] = malloc(6);
        if (!children[i]) abort();
    }
    memcpy(children[1], input, 6);
    uint8_t *saved = children[1];
    children[1] = NULL;
    for (size_t i = 0; i < 2; ++i)
        free(children[i]);
    free(children);
    gain(saved);
    if (memcmp(saved, expected, 6) != 0) abort();
    free(saved);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gain(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Double sample amplitude with saturation at the byte limit
    for sample in data {
        *sample = sample.saturating_mul(2);
    }
}
*/
