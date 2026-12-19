// Passes a released allocation to a synchronous Rust callee
// Places the stale access in the foreign unit

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_foreign_uaf(uint8_t *value);

int main(void) {
    uint8_t *value = malloc(1);
    if (value == NULL) return EXIT_FAILURE;

    // Give the allocation a known value before its lifetime ends
    *value = UINT8_C(37);
    free(value);

    // INTENTIONAL UB: the foreign read follows the completed release
    const uint32_t stale = lb_foreign_uaf(value);
    printf("stale=%u\n", stale);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads a byte after its allocation has been released
///
/// # Safety
/// No valid call exists because this case intentionally reads released storage
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_foreign_uaf(value: *mut u8) -> u32 {
    // SAFETY: intentionally violated to exercise the foreign use after free
    u32::from(unsafe { *value })
}
*/
