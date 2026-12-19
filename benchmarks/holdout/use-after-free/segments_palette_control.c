// The assembler retires fragments as it transfers their bytes into a contiguous record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void palette(uint8_t *base);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    uint8_t *parts[2];
    const size_t sizes[] = {7 / 2, 7 - 7 / 2};
    size_t offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        parts[i] = malloc(sizes[i]);
        if (!parts[i]) abort();
        memcpy(parts[i], input + offset, sizes[i]);
        offset += sizes[i];
    }
    uint8_t *record = malloc(7);
    if (!record) abort();
    offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        memcpy(record + offset, parts[i], sizes[i]);
        offset += sizes[i];
        free(parts[i]);
    }
    palette(record);
    if (memcmp(record, expected, 7) != 0) abort();
    free(record);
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
