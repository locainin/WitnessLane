// The arena reuses a rewound scratch reservation while preserving an earlier record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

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
        normalize_time(scratch);
        if (memcmp(scratch, expected, 6) != 0) abort();
        // Rewind the reservation without passing its interior address to free
        memset(scratch, 0, 6);
        top = checkpoint;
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
pub unsafe extern "C" fn normalize_time(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize minute overflow in a sequence of hour and minute pairs
    for time in data.chunks_exact_mut(2) {
        time[0] = (time[0] + time[1] / 60) % 24;
        time[1] %= 60;
    }
}
*/
