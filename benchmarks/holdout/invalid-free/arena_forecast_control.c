// The arena reuses a rewound scratch reservation while preserving an earlier record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    uint8_t *arena = malloc(2 * 7);
    if (!arena) abort();
    size_t top = 0;
    memcpy(arena, input, 7);
    top += 7;
    size_t checkpoint = top;
    for (size_t pass = 0; pass < 2; ++pass) {
        if (top + 7 > 2 * 7) abort();
        uint8_t *scratch = arena + top;
        top += 7;
        memcpy(scratch, arena, 7);
        forecast(scratch);
        if (memcmp(scratch, expected, 7) != 0) abort();
        // Rewind the reservation without passing its interior address to free
        memset(scratch, 0, 7);
        top = checkpoint;
    }
    if (memcmp(arena, input, 7) != 0) abort();
    free(arena);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forecast(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Propagate the most recent forecast into missing time slots
    let mut last = 0;
    for entry in data {
        if *entry == 0 {
            *entry = last;
        } else {
            last = *entry;
        }
    }
}
*/
