// The parser saves an offset across growth and rebuilds its view from the returned base

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void mirror(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8};
    const uint8_t expected[] = {4, 3, 2, 1, 8, 7, 6, 5};

    uint8_t *base = malloc(8 + 1);
    if (!base) abort();
    base[0] = 1;
    memcpy(base + 1, input, 8);
    size_t offset = base[0];
    uint8_t *grown = realloc(base, 8 + 8);
    if (!grown) {
        free(base);
        abort();
    }
    mirror(grown + offset);
    if (memcmp(grown + offset, expected, 8) != 0) abort();
    free(grown);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mirror(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mirror a grid of pixels within each scanline
    for row in data.chunks_exact_mut(4) {
        row.reverse();
    }
}
*/
