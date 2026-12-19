// Cancellation removes a queued job before the normal completion pass

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void receipt(uint8_t *base);

int main(void) {
    const uint8_t input[] = {2, 23, 5, 4, 0, 19};
    const uint8_t expected[] = {2, 46, 5, 20, 0, 0};

    uint8_t *queue[3];
    for (size_t i = 0; i < 3; ++i) {
        queue[i] = malloc(6);
        if (!queue[i]) abort();
        memcpy(queue[i], input, 6);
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
        receipt(queue[i]);
        if (memcmp(queue[i], expected, 6) != 0) abort();
        free(queue[i]);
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
