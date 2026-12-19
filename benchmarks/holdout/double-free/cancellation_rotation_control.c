// Cancellation removes a queued job before the normal completion pass

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rotation(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    uint8_t *queue[3];
    for (size_t i = 0; i < 3; ++i) {
        queue[i] = malloc(5);
        if (!queue[i]) abort();
        memcpy(queue[i], input, 5);
    }
    const size_t requests[] = {1, 1, 2};
    size_t cancelled = 0;
    for (size_t i = 0; i < 3; ++i) {
        size_t index = requests[i];
        if (!queue[index]) continue;
        free(queue[index]);
        queue[index] = NULL;
        ++cancelled;
    }
    if (cancelled != 2) abort();
    for (size_t i = 0; i < 3; ++i) {
        if (!queue[i]) continue;
        rotation(queue[i]);
        if (memcmp(queue[i], expected, 5) != 0) abort();
        free(queue[i]);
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
