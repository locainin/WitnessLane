// A private snapshot outlives the discarded draft and absorbs all edits

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void whitespace(uint8_t *base);

int main(void) {
    const uint8_t input[] = {65, 32, 32, 66, 32, 32, 32, 67};
    const uint8_t expected[] = {65, 32, 66, 32, 67, 0, 0, 0};

    uint8_t *draft = malloc(8);
    if (!draft) abort();
    memcpy(draft, input, 8);
    uint8_t *snapshot = malloc(8);
    if (!snapshot) abort();
    memcpy(snapshot, draft, 8);
    memset(draft, 0, 8);
    free(draft);
    whitespace(snapshot);
    if (memcmp(snapshot, expected, 8) != 0) abort();
    free(snapshot);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn whitespace(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Collapse adjacent spaces and clear the unused tail
    let mut used = 0;
    for i in 0..data.len() {
        if data[i] != b' ' || used == 0 || data[used - 1] != b' ' {
            data[used] = data[i];
            used += 1;
        }
    }
    data[used..].fill(0);
}
*/
