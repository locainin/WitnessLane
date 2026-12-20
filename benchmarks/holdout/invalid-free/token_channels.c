// The decoder treats a suffix of the original message as an independently allocated token

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void channels(uint8_t *base);

int main(void) {
    const uint8_t input[] = {1, 10, 2, 20, 3, 30};
    const uint8_t expected[] = {1, 2, 3, 10, 20, 30};

    const uint8_t prefix[] = {'i', 'd', ':'};
    uint8_t *message = malloc(sizeof prefix + 6);
    if (!message) abort();
    memcpy(message, prefix, sizeof prefix);
    memcpy(message + sizeof prefix, input, 6);
    uint8_t *delimiter = memchr(message, ':', sizeof prefix);
    if (!delimiter) abort();
    uint8_t *token = delimiter + 1;
    channels(token);
    if (memcmp(token, expected, 6) != 0) abort();
    if (memcmp(message, prefix, sizeof prefix) != 0) abort();
    // INTENTIONAL UB: the token starts just after the delimiter in the message
    free(token);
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
