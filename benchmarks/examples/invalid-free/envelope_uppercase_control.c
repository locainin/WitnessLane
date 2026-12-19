// A borrowed array field is updated while its enclosing heap object owns the storage

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct envelope {
    uint32_t sequence;
    uint8_t payload[6];
};

extern void uppercase(uint8_t *base);

int main(void) {
    const uint8_t input[] = {97, 98, 47, 88, 55, 122};
    const uint8_t expected[] = {65, 66, 47, 88, 55, 90};

    struct envelope *owner = malloc(sizeof *owner);
    if (!owner) abort();
    owner->sequence = 42;
    memcpy(owner->payload, input, 6);
    uppercase(owner->payload);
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
pub unsafe extern "C" fn uppercase(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize lowercase letters while preserving digits and separators
    data.make_ascii_uppercase();
}
*/
