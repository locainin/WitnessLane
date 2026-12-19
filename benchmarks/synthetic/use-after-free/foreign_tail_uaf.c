// Uses a direct synchronous Rust update while the allocation is live
// Places the stale access in the allocating C host after release
// Uses one libc allocation generation and no escaped pointer

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint32_t lb_uaf_probe(uint8_t *value);

int main(void) {
    uint8_t *records = malloc(1);
    if (records == NULL) return EXIT_FAILURE;

    // Seed the byte so the foreign update has an observable input
    *records = UINT8_C(11);
    const uint32_t live = lb_uaf_probe(records);

    free(records);

    // INTENTIONAL UB: the completed release precedes this host read
    const uint32_t stale = *(volatile uint8_t *)records;
    printf("live=%u stale=%u\n", live, stale);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Updates one live scalar without retaining the borrowed pointer
///
/// # Safety
/// `value` must name one live readable byte for the duration of the call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_uaf_probe(value: *mut u8) -> u32 {
    // SAFETY: the caller invokes this before releasing the allocation
    unsafe {
        *value = (*value).wrapping_add(4);
        u32::from(*value)
    }
}
*/
