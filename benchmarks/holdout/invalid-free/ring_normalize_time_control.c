// Only a wrapped ring record requires a separate allocation for contiguous editing

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

    const size_t capacity = 6 + 2;
    uint8_t *ring = malloc(capacity);
    if (!ring) abort();
    const size_t starts[] = {1, 6};
    for (size_t pass = 0; pass < 2; ++pass) {
        size_t start = starts[pass];
        for (size_t i = 0; i < 6; ++i)
            ring[(start + i) % capacity] = input[i];
        int wrapped = start + 6 > capacity;
        uint8_t *view = ring + start;
        if (wrapped) {
            view = malloc(6);
            if (!view) abort();
            for (size_t i = 0; i < 6; ++i)
                view[i] = ring[(start + i) % capacity];
        }
        normalize_time(view);
        if (memcmp(view, expected, 6) != 0) abort();
        if (wrapped) {
            for (size_t i = 0; i < 6; ++i)
                ring[(start + i) % capacity] = view[i];
            free(view);
        }
        for (size_t i = 0; i < 6; ++i)
            if (ring[(start + i) % capacity] != expected[i]) abort();
    }
    free(ring);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn normalize_time(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize minute overflow in a sequence of hour and minute pairs
    for time in data.chunks_exact_mut(2) {
        time[0] = (time[0] + time[1] / 60) % 24;
        time[1] %= 60;
    }
}
*/
