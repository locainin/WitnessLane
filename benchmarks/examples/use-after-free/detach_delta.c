// The parent still owns the meter record when the caller saves a view of the last increment

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void delta(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 6, 6, 10, 19, 22};
    const uint8_t expected[] = {4, 2, 0, 4, 9, 3};

    uint8_t **children = calloc(2, sizeof *children);
    if (!children) abort();
    for (size_t i = 0; i < 2; ++i) {
        children[i] = malloc(6);
        if (!children[i]) abort();
    }
    memcpy(children[1], input, 6);
    uint8_t *saved = children[1];
    delta(saved);
    if (memcmp(saved, expected, 6) != 0) abort();
    const uint8_t *last = saved + 5;
    for (size_t i = 0; i < 2; ++i)
        free(children[i]);
    free(children);
    // INTENTIONAL UB: parent cleanup already released the selected child
    volatile uint8_t increment = *last;
    (void)increment;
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
