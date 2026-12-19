// A stale ticket cannot resolve to the replacement allocation in a recycled slot

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gaps(uint8_t *base);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    uint8_t *old = malloc(8);
    if (!old) abort();
    memcpy(old, input, 8);
    gaps(old);
    if (memcmp(old, expected, 8) != 0) abort();
    size_t generation = 1;
    size_t tickets[] = {generation, generation + 1};
    free(old);
    ++generation;
    uint8_t *current = malloc(8);
    if (!current) abort();
    memcpy(current, input, 8);
    size_t edits = 0;
    for (size_t i = 0; i < 2; ++i) {
        if (tickets[i] != generation) continue;
        gaps(current);
        ++edits;
    }
    if (edits != 1) abort();
    if (memcmp(current, expected, 8) != 0) abort();
    free(current);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gaps(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Interpolate isolated missing readings between known neighbors
    for i in 1..data.len() - 1 {
        if data[i] == 0 {
            data[i] = data[i - 1].midpoint(data[i + 1]);
        }
    }
}
*/
