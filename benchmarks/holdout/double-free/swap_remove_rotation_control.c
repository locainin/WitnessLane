// Removing a middle element moves the last owner into the hole before pool teardown

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rotation(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    uint8_t *pool[3];
    size_t count = 3;
    for (size_t i = 0; i < count; ++i) {
        pool[i] = malloc(5);
        if (!pool[i]) abort();
        memcpy(pool[i], input, 5);
    }
    uint8_t *removed = pool[1];
    pool[1] = pool[--count];
    rotation(removed);
    if (memcmp(removed, expected, 5) != 0) abort();
    free(removed);
    // The stale tail slot lies outside the live prefix
    for (size_t i = 0; i < count; ++i) {
        rotation(pool[i]);
        if (memcmp(pool[i], expected, 5) != 0) abort();
        free(pool[i]);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rotation(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Advance the duty roster by one shift
    data.rotate_left(1);
}
*/
