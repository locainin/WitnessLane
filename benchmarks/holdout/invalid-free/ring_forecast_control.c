// Only a wrapped ring record requires a separate allocation for contiguous editing

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    const size_t capacity = 7 + 2;
    uint8_t *ring = malloc(capacity);
    if (!ring) abort();
    const size_t starts[] = {1, 7};
    for (size_t pass = 0; pass < 2; ++pass) {
        size_t start = starts[pass];
        for (size_t i = 0; i < 7; ++i)
            ring[(start + i) % capacity] = input[i];
        int wrapped = start + 7 > capacity;
        uint8_t *view = ring + start;
        if (wrapped) {
            view = malloc(7);
            if (!view) abort();
            for (size_t i = 0; i < 7; ++i)
                view[i] = ring[(start + i) % capacity];
        }
        forecast(view);
        if (memcmp(view, expected, 7) != 0) abort();
        if (wrapped) {
            for (size_t i = 0; i < 7; ++i)
                ring[(start + i) % capacity] = view[i];
            free(view);
        }
        for (size_t i = 0; i < 7; ++i)
            if (ring[(start + i) % capacity] != expected[i]) abort();
    }
    free(ring);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forecast(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Propagate the most recent forecast into missing time slots
    let mut last = 0;
    for entry in data {
        if *entry == 0 {
            *entry = last;
        } else {
            last = *entry;
        }
    }
}
*/
