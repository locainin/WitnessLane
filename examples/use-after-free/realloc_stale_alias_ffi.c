// Keeps an old alias across a successful nonzero realloc
// Reads that alias after the allocation generation changes

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_realloc_noise(uint8_t *value);

int main(void) {
    uint8_t *value = malloc(64);
    if (value == NULL) return EXIT_FAILURE;

    *value = UINT8_C(23);
    uint8_t *old_alias = value;
    const uint32_t live = lb_realloc_noise(value);

    // A nonzero successful realloc ends the original generation
    uint8_t *grown = realloc(value, 2U * 1024U * 1024U);
    if (grown == NULL) {
        free(value);
        return EXIT_FAILURE;
    }

    // INTENTIONAL UB: old_alias belongs to the ended generation
    const uint32_t stale = *(volatile uint8_t *)old_alias;
    free(grown);
    printf("live=%u stale=%u\n", live, stale);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads one byte during a synchronous live borrow
///
/// # Safety
/// `value` must name one initialized live byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_realloc_noise(value: *mut u8) -> u32 {
    // SAFETY: the host calls before reallocating the storage
    u32::from(unsafe { *value })
}
*/
