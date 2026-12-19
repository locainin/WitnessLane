// A delimiter search yields a borrowed suffix and the original message remains the only owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    const uint8_t prefix[] = {'i', 'd', ':'};
    uint8_t *message = malloc(sizeof prefix + 7);
    if (!message) abort();
    memcpy(message, prefix, sizeof prefix);
    memcpy(message + sizeof prefix, input, 7);
    uint8_t *delimiter = memchr(message, ':', sizeof prefix);
    if (!delimiter) abort();
    uint8_t *token = delimiter + 1;
    forecast(token);
    if (memcmp(token, expected, 7) != 0) abort();
    if (memcmp(message, prefix, sizeof prefix) != 0) abort();
    free(message);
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
