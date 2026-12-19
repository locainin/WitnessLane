// A column editor gathers strided fields and scatters the result back before cleanup

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

    uint8_t *table = malloc(2 * 6);
    if (!table) abort();
    for (size_t i = 0; i < 6; ++i) {
        table[2 * i] = (uint8_t)i;
        table[2 * i + 1] = input[i];
    }
    uint8_t *column = malloc(6);
    if (!column) abort();
    for (size_t i = 0; i < 6; ++i)
        column[i] = table[2 * i + 1];
    normalize_time(column);
    if (memcmp(column, expected, 6) != 0) abort();
    for (size_t i = 0; i < 6; ++i)
        table[2 * i + 1] = column[i];
    free(column);
    for (size_t i = 0; i < 6; ++i) {
        if (table[2 * i] != i || table[2 * i + 1] != expected[i]) abort();
    }
    free(table);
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
