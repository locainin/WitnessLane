// Teardown retains a stale tail entry after moving the final owner into the middle

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void permissions(uint8_t *base);

int main(void) {
    const uint8_t input[] = {0, 1, 6, 127, 255, 64};
    const uint8_t expected[] = {0, 1, 2, 7, 8, 1};

    uint8_t *pool[3];
    size_t count = 3;
    for (size_t i = 0; i < count; ++i) {
        pool[i] = malloc(6);
        if (!pool[i]) abort();
        memcpy(pool[i], input, 6);
    }
    uint8_t *removed = pool[1];
    pool[1] = pool[--count];
    permissions(removed);
    if (memcmp(removed, expected, 6) != 0) abort();
    free(removed);
    // Finish editing the two remaining records before teardown
    for (size_t i = 0; i < count; ++i) {
        permissions(pool[i]);
        if (memcmp(pool[i], expected, 6) != 0) abort();
    }
    // INTENTIONAL UB: the original extent includes a duplicate of the moved tail
    for (size_t i = 0; i < 3; ++i)
        free(pool[i]);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn permissions(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Count enabled permission bits per record
    for mask in data {
        *mask = mask.count_ones() as u8;
    }
}
*/
