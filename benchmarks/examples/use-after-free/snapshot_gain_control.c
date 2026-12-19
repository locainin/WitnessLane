// A private snapshot outlives the discarded draft and absorbs all edits

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gain(uint8_t *base);

int main(void) {
    const uint8_t input[] = {0, 3, 127, 128, 177, 250};
    const uint8_t expected[] = {0, 6, 254, 255, 255, 255};

    uint8_t *draft = malloc(6);
    if (!draft) abort();
    memcpy(draft, input, 6);
    uint8_t *snapshot = malloc(6);
    if (!snapshot) abort();
    memcpy(snapshot, draft, 6);
    memset(draft, 0, 6);
    free(draft);
    gain(snapshot);
    if (memcmp(snapshot, expected, 6) != 0) abort();
    free(snapshot);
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
