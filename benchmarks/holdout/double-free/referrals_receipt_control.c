// Only the last of three independent claims releases the shared result

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void receipt(uint8_t *base);

int main(void) {
    const uint8_t input[] = {2, 23, 5, 4, 0, 19};
    const uint8_t expected[] = {2, 46, 5, 20, 0, 0};

    uint8_t *result = malloc(6);
    if (!result) abort();
    memcpy(result, input, 6);
    receipt(result);
    size_t claims = 3;
    uint8_t *readers[] = {result, result, result};
    for (size_t i = 0; i < 3; ++i) {
        if (memcmp(readers[i], expected, 6) != 0) abort();
        if (--claims == 0) free(readers[i]);
    }
    if (claims) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn receipt(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Compute line totals from quantity and unit price
    for line in data.chunks_exact_mut(2) {
        line[1] *= line[0];
    }
}
*/
