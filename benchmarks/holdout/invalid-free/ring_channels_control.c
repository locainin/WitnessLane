// Only a wrapped ring record requires a separate allocation for contiguous editing

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void channels(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 10, 2, 20, 3, 30};
    const uint8_t expected[] = {1, 2, 3, 10, 20, 30};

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
        channels(view);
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
pub unsafe extern "C" fn channels(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Separate interleaved stereo samples into left and right planes
    let stereo = *data;
    let (left, right) = data.split_at_mut(stereo.len() / 2);
    for (i, frame) in stereo.chunks_exact(2).enumerate() {
        left[i] = frame[0];
        right[i] = frame[1];
    }
}
*/
