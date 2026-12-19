// Selects null or one live allocation through a foreign-derived branch
// Frees null first and then releases the live base exactly once

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_null_release_probe(uint8_t *value);

int main(void) {
    uint8_t *value = calloc(16, 1);
    if (value == NULL) return EXIT_FAILURE;

    // A live foreign read decides which supported branch is taken
    value[0] = UINT8_C(0x6b);
    const uint32_t token = lb_null_release_probe(value);
    uint8_t *selected = token == UINT32_C(0x6b) ? NULL : value;

    // free(NULL) is a defined no-op and ends no allocation generation
    free(selected);
    // The original base still names the only live generation
    free(value);
    printf("null-token=%u\n", token);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads one live byte without retaining the borrowed pointer
///
/// # Safety
/// `value` must name one initialized live byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_null_release_probe(value: *mut u8) -> u32 {
    // SAFETY: the host keeps this allocation live through the call
    u32::from(unsafe { *value })
}
*/
