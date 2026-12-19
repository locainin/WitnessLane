// The editor borrows the middle row while the owner retains the entire grid

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void uppercase(uint8_t *base);

int main(void) {
    const uint8_t input[] = {97, 98, 47, 88, 55, 122};
    const uint8_t expected[] = {65, 66, 47, 88, 55, 90};

    uint8_t *grid = calloc(3, 6);
    if (!grid) abort();
    uint8_t *row = grid + 6;
    memcpy(row, input, 6);
    uppercase(row);
    if (memcmp(row, expected, 6) != 0) abort();
    if (grid[6 - 1] || grid[2 * 6]) abort();
    free(grid);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn uppercase(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize lowercase letters while preserving digits and separators
    data.make_ascii_uppercase();
}
*/
