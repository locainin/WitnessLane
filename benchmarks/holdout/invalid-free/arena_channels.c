// The mixer releases the scratch reservation separately when it rewinds the arena

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void channels(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 10, 2, 20, 3, 30};
    const uint8_t expected[] = {1, 2, 3, 10, 20, 30};

    uint8_t *arena = malloc(2 * 6);
    if (!arena) abort();
    size_t top = 0;
    memcpy(arena, input, 6);
    top += 6;
    size_t checkpoint = top;
    for (size_t pass = 0; pass < 2; ++pass) {
        if (top + 6 > 2 * 6) abort();
        uint8_t *scratch = arena + top;
        top += 6;
        memcpy(scratch, arena, 6);
        channels(scratch);
        if (memcmp(scratch, expected, 6) != 0) abort();
        // Rewind the first reservation and retire the last one
        memset(scratch, 0, 6);
        top = checkpoint;
        // INTENTIONAL UB: both reservations are slices of the same arena
        if (pass == 1) free(scratch);
    }
    if (memcmp(arena, input, 6) != 0) abort();
    free(arena);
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
