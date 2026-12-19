// The assembler retires fragments as it transfers their bytes into a contiguous record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gaps(uint8_t *base);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    uint8_t *parts[2];
    const size_t sizes[] = {8 / 2, 8 - 8 / 2};
    size_t offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        parts[i] = malloc(sizes[i]);
        if (!parts[i]) abort();
        memcpy(parts[i], input + offset, sizes[i]);
        offset += sizes[i];
    }
    uint8_t *record = malloc(8);
    if (!record) abort();
    offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        memcpy(record + offset, parts[i], sizes[i]);
        offset += sizes[i];
        free(parts[i]);
    }
    gaps(record);
    if (memcmp(record, expected, 8) != 0) abort();
    free(record);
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
