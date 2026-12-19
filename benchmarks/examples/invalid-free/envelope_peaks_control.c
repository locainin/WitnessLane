// A borrowed array field is updated while its enclosing heap object owns the storage

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct envelope {
    uint32_t sequence;
    uint8_t payload[8];
};

extern void peaks(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 7, 2, 4, 4, 1, 6, 0};
    const uint8_t expected[] = {0, 1, 0, 0, 0, 0, 1, 0};

    struct envelope *owner = malloc(sizeof *owner);
    if (!owner) abort();
    owner->sequence = 42;
    memcpy(owner->payload, input, 8);
    peaks(owner->payload);
    if (memcmp(owner->payload, expected, 8) != 0) abort();
    if (owner->sequence != 42) abort();
    free(owner);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peaks(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mark strict local maxima, excluding the endpoints
    let original = *data;
    data.fill(0);
    for (i, window) in original.windows(3).enumerate() {
        data[i + 1] = u8::from(window[1] > window[0] && window[1] > window[2]);
    }
}
*/
