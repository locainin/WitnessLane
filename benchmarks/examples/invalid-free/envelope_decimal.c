// The envelope destructor passes the payload field to the allocator

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct envelope {
    uint32_t sequence;
    uint8_t payload[6];
};

extern void decimal(uint8_t *base);

int main(void) {
    const uint8_t input[] = {21, 66, 144, 0, 0, 0};
    const uint8_t expected[] = {1, 5, 4, 2, 9, 0};

    struct envelope *owner = malloc(sizeof *owner);
    if (!owner) abort();
    owner->sequence = 42;
    memcpy(owner->payload, input, 6);
    decimal(owner->payload);
    if (memcmp(owner->payload, expected, 6) != 0) abort();
    if (owner->sequence != 42) abort();
    // INTENTIONAL UB: the payload starts after the sequence field
    free(owner->payload);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn decimal(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Unpack the decimal nibbles of each packed price into separate digits
    for i in (0..data.len() / 2).rev() {
        let pair = data[i];
        data[2 * i] = pair >> 4;
        data[2 * i + 1] = pair & 15;
    }
}
*/
