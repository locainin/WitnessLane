// A private snapshot outlives the discarded draft and absorbs all edits

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void mirror(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8};
    const uint8_t expected[] = {4, 3, 2, 1, 8, 7, 6, 5};

    uint8_t *draft = malloc(8);
    if (!draft) abort();
    memcpy(draft, input, 8);
    uint8_t *snapshot = malloc(8);
    if (!snapshot) abort();
    memcpy(snapshot, draft, 8);
    memset(draft, 0, 8);
    free(draft);
    mirror(snapshot);
    if (memcmp(snapshot, expected, 8) != 0) abort();
    free(snapshot);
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
