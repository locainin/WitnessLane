// A scratch buffer owns storage only when the requested record exceeds inline capacity

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void decimal(uint8_t *base);

int main(void) {
    const uint8_t input[] = {21, 66, 144, 0, 0, 0};
    const uint8_t expected[] = {1, 5, 4, 2, 9, 0};

    uint8_t local[6];
    for (size_t capacity = 6 - 1; capacity <= 6; ++capacity) {
        uint8_t *buffer = capacity < 6 ? malloc(6) : local;
        if (!buffer) abort();
        memcpy(buffer, input, 6);
        decimal(buffer);
        if (memcmp(buffer, expected, 6) != 0) abort();
        if (buffer != local) free(buffer);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn decimal(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Unpack the decimal nibbles of each packed price into separate digits
    for i in (0..data.len() / 2).rev() {
        let pair = data[i];
        data[2 * i] = pair >> 4;
        data[2 * i + 1] = pair & 15;
    }
}
*/
