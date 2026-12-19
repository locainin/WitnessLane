// A delimiter search yields a borrowed suffix and the original message remains the only owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

    const uint8_t prefix[] = {'i', 'd', ':'};
    uint8_t *message = malloc(sizeof prefix + 6);
    if (!message) abort();
    memcpy(message, prefix, sizeof prefix);
    memcpy(message + sizeof prefix, input, 6);
    uint8_t *delimiter = memchr(message, ':', sizeof prefix);
    if (!delimiter) abort();
    uint8_t *token = delimiter + 1;
    normalize_time(token);
    if (memcmp(token, expected, 6) != 0) abort();
    if (memcmp(message, prefix, sizeof prefix) != 0) abort();
    free(message);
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
