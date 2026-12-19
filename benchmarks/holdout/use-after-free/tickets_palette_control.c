// A stale ticket cannot resolve to the replacement allocation in a recycled slot

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void palette(uint8_t *base);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    uint8_t *old = malloc(7);
    if (!old) abort();
    memcpy(old, input, 7);
    palette(old);
    if (memcmp(old, expected, 7) != 0) abort();
    size_t generation = 1;
    size_t tickets[] = {generation, generation + 1};
    free(old);
    ++generation;
    uint8_t *current = malloc(7);
    if (!current) abort();
    memcpy(current, input, 7);
    size_t edits = 0;
    for (size_t i = 0; i < 2; ++i) {
        if (tickets[i] != generation) continue;
        palette(current);
        ++edits;
    }
    if (edits != 1) abort();
    if (memcmp(current, expected, 7) != 0) abort();
    free(current);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn palette(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Resolve indexed colors through a brightness palette
    let colors = [20, 60, 140, 250];
    for index in data {
        *index = colors[usize::from(*index)];
    }
}
*/
