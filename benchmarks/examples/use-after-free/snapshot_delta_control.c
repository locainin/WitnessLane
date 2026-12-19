// A private snapshot outlives the discarded draft and absorbs all edits

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void delta(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 6, 6, 10, 19, 22};
    const uint8_t expected[] = {4, 2, 0, 4, 9, 3};

    uint8_t *draft = malloc(6);
    if (!draft) abort();
    memcpy(draft, input, 6);
    uint8_t *snapshot = malloc(6);
    if (!snapshot) abort();
    memcpy(snapshot, draft, 6);
    memset(draft, 0, 6);
    free(draft);
    delta(snapshot);
    if (memcmp(snapshot, expected, 6) != 0) abort();
    free(snapshot);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn delta(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Convert cumulative meter readings to increments, keeping the initial reading
    for i in (1..data.len()).rev() {
        data[i] -= data[i - 1];
    }
}
*/
