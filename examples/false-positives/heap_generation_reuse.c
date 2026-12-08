// Exercises three valid libc allocation generations in one mixed run
// Covers malloc, calloc, and nonzero realloc without stale aliases
// Frees every surviving generation exactly once at its base pointer

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_generation_mix(uint8_t *value);

int main(void) {
    uint8_t *first = malloc(8);
    if (first == NULL) return EXIT_FAILURE;
    first[0] = 3;
    const uint32_t first_result = lb_generation_mix(first);
    free(first);

    uint8_t *second = calloc(8, 1);
    if (second == NULL) return EXIT_FAILURE;
    second[0] = 9;
    const uint32_t second_result = lb_generation_mix(second);

    // A failed nonzero realloc leaves second live and unchanged
    uint8_t *grown = realloc(second, 32);
    if (grown == NULL) {
        free(second);
        return EXIT_FAILURE;
    }

    grown[17] = 21;
    const uint32_t third_result = lb_generation_mix(grown);
    free(grown);

    printf("generations=%u,%u,%u\n", first_result, second_result, third_result);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Updates the first byte of one live allocation generation
///
/// # Safety
/// `value` must be live, writable, aligned for `u8`, and exclusively borrowed
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_generation_mix(value: *mut u8) -> u32 {
    // SAFETY: the caller retains one live byte throughout the call
    let updated = unsafe { *value }.wrapping_mul(5).wrapping_add(1);
    // SAFETY: the same one-byte exclusive borrow remains active
    unsafe { *value = updated };
    u32::from(updated)
}
*/
