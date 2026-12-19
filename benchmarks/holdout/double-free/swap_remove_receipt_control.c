// Removing a middle element moves the last owner into the hole before pool teardown

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void receipt(uint8_t *base);

int main(void) {
    const uint8_t input[] = {2, 23, 5, 4, 0, 19};
    const uint8_t expected[] = {2, 46, 5, 20, 0, 0};

    uint8_t *pool[3];
    size_t count = 3;
    for (size_t i = 0; i < count; ++i) {
        pool[i] = malloc(6);
        if (!pool[i]) abort();
        memcpy(pool[i], input, 6);
    }
    uint8_t *removed = pool[1];
    pool[1] = pool[--count];
    receipt(removed);
    if (memcmp(removed, expected, 6) != 0) abort();
    free(removed);
    // The stale tail slot lies outside the live prefix
    for (size_t i = 0; i < count; ++i) {
        receipt(pool[i]);
        if (memcmp(pool[i], expected, 6) != 0) abort();
        free(pool[i]);
    }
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
