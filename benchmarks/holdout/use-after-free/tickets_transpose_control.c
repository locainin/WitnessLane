// A stale ticket cannot resolve to the replacement allocation in a recycled slot

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void transpose(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    uint8_t *old = malloc(9);
    if (!old) abort();
    memcpy(old, input, 9);
    transpose(old);
    if (memcmp(old, expected, 9) != 0) abort();
    size_t generation = 1;
    size_t tickets[] = {generation, generation + 1};
    free(old);
    ++generation;
    uint8_t *current = malloc(9);
    if (!current) abort();
    memcpy(current, input, 9);
    size_t edits = 0;
    for (size_t i = 0; i < 2; ++i) {
        if (tickets[i] != generation) continue;
        transpose(current);
        ++edits;
    }
    if (edits != 1) abort();
    if (memcmp(current, expected, 9) != 0) abort();
    free(current);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 9 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpose(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 9]>() };
    // Transpose the square tile across its main diagonal
    for i in 0..3 {
        for j in 0..i {
            data.swap(3 * i + j, 3 * j + i);
        }
    }
}
*/
