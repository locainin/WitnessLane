// The grayscale editor releases the middle row as a standalone image

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gray(uint8_t *base);

int main(void) {
    const uint8_t input[] = {30, 60, 90, 210, 120, 60};
    const uint8_t expected[] = {60, 60, 60, 130, 130, 130};

    uint8_t *grid = calloc(3, 6);
    if (!grid) abort();
    uint8_t *row = grid + 6;
    memcpy(row, input, 6);
    gray(row);
    if (memcmp(row, expected, 6) != 0) abort();
    if (grid[6 - 1] || grid[2 * 6]) abort();
    // INTENTIONAL UB: the row belongs to a single three-row allocation
    free(row);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gray(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Replace each RGB pixel with its mean intensity in all channels
    for pixel in data.chunks_exact_mut(3) {
        let mean = pixel.iter().map(|&x| u16::from(x)).sum::<u16>() / 3;
        pixel.fill(mean as u8);
    }
}
*/
