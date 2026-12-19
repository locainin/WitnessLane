// A checksum step still uses the last fragment after assembling the matrix

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void transpose(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    uint8_t *parts[2];
    const size_t sizes[] = {9 / 2, 9 - 9 / 2};
    size_t offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        parts[i] = malloc(sizes[i]);
        if (!parts[i]) abort();
        memcpy(parts[i], input + offset, sizes[i]);
        offset += sizes[i];
    }
    uint8_t *record = malloc(9);
    if (!record) abort();
    const uint8_t *tail = parts[1];
    offset = 0;
    for (size_t i = 0; i < 2; ++i) {
        memcpy(record + offset, parts[i], sizes[i]);
        offset += sizes[i];
        free(parts[i]);
    }
    transpose(record);
    if (memcmp(record, expected, 9) != 0) abort();
    // INTENTIONAL UB: the tail bytes were copied before the fragment was released
    volatile uint8_t checksum = record[0] ^ tail[sizes[1] - 1];
    (void)checksum;
    free(record);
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
