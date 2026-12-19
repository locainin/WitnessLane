// The editor borrows the middle row while the owner retains the entire grid

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void peaks(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 7, 2, 4, 4, 1, 6, 0};
    const uint8_t expected[] = {0, 1, 0, 0, 0, 0, 1, 0};

    uint8_t *grid = calloc(3, 8);
    if (!grid) abort();
    uint8_t *row = grid + 8;
    memcpy(row, input, 8);
    peaks(row);
    if (memcmp(row, expected, 8) != 0) abort();
    if (grid[8 - 1] || grid[2 * 8]) abort();
    free(grid);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peaks(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mark strict local maxima, excluding the endpoints
    let original = *data;
    data.fill(0);
    for (i, window) in original.windows(3).enumerate() {
        data[i + 1] = u8::from(window[1] > window[0] && window[1] > window[2]);
    }
}
*/
