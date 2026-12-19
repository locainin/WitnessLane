// A column editor gathers strided fields and scatters the result back before cleanup

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    uint8_t *table = malloc(2 * 7);
    if (!table) abort();
    for (size_t i = 0; i < 7; ++i) {
        table[2 * i] = (uint8_t)i;
        table[2 * i + 1] = input[i];
    }
    uint8_t *column = malloc(7);
    if (!column) abort();
    for (size_t i = 0; i < 7; ++i)
        column[i] = table[2 * i + 1];
    forecast(column);
    if (memcmp(column, expected, 7) != 0) abort();
    for (size_t i = 0; i < 7; ++i)
        table[2 * i + 1] = column[i];
    free(column);
    for (size_t i = 0; i < 7; ++i) {
        if (table[2 * i] != i || table[2 * i + 1] != expected[i]) abort();
    }
    free(table);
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
