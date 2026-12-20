// The parser saves an offset across growth and rebuilds its view from the returned base

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void delta(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 6, 6, 10, 19, 22};
    const uint8_t expected[] = {4, 2, 0, 4, 9, 3};

    uint8_t *base = malloc(6 + 1);
    if (!base) abort();
    base[0] = 1;
    memcpy(base + 1, input, 6);
    size_t offset = base[0];
    uint8_t *grown = realloc(base, 6 + 8);
    if (!grown) {
        free(base);
        abort();
    }
    delta(grown + offset);
    if (memcmp(grown + offset, expected, 6) != 0) abort();
    free(grown);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn delta(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Convert cumulative meter readings to increments, keeping the initial reading
    for i in (1..data.len()).rev() {
        data[i] -= data[i - 1];
    }
}
*/
