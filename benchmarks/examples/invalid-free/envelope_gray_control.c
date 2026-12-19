// A borrowed array field is updated while its enclosing heap object owns the storage

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct envelope {
    uint32_t sequence;
    uint8_t payload[6];
};

extern void gray(uint8_t *base);

int main(void) {
    const uint8_t input[] = {30, 60, 90, 210, 120, 60};
    const uint8_t expected[] = {60, 60, 60, 130, 130, 130};

    struct envelope *owner = malloc(sizeof *owner);
    if (!owner) abort();
    owner->sequence = 42;
    memcpy(owner->payload, input, 6);
    gray(owner->payload);
    if (memcmp(owner->payload, expected, 6) != 0) abort();
    if (owner->sequence != 42) abort();
    free(owner);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gray(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Replace each RGB pixel with its mean intensity in all channels
    for pixel in data.chunks_exact_mut(3) {
        let mean = pixel.iter().map(|&x| u16::from(x)).sum::<u16>() / 3;
        pixel.fill(mean as u8);
    }
}
*/
