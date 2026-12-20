// A column editor gathers strided fields and scatters the result back before cleanup

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void channels(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 10, 2, 20, 3, 30};
    const uint8_t expected[] = {1, 2, 3, 10, 20, 30};

    uint8_t *table = malloc(2 * 6);
    if (!table) abort();
    for (size_t i = 0; i < 6; ++i) {
        table[2 * i] = (uint8_t)i;
        table[2 * i + 1] = input[i];
    }
    uint8_t *column = malloc(6);
    if (!column) abort();
    for (size_t i = 0; i < 6; ++i)
        column[i] = table[2 * i + 1];
    channels(column);
    if (memcmp(column, expected, 6) != 0) abort();
    for (size_t i = 0; i < 6; ++i)
        table[2 * i + 1] = column[i];
    free(column);
    for (size_t i = 0; i < 6; ++i) {
        if (table[2 * i] != i || table[2 * i + 1] != expected[i]) abort();
    }
    free(table);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn channels(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Separate interleaved stereo samples into left and right planes
    let stereo = *data;
    let (left, right) = data.split_at_mut(stereo.len() / 2);
    for (i, frame) in stereo.chunks_exact(2).enumerate() {
        left[i] = frame[0];
        right[i] = frame[1];
    }
}
*/
