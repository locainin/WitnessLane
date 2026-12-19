// Passes a released aligned allocation to a wide Rust access
// Keeps the Rust compiler's base alignment check visible

#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

extern uint64_t lb_wide_probe(uint64_t *value);

int main(void) {
    uint64_t *value = malloc(sizeof(*value));
    if (value == NULL) return EXIT_FAILURE;

    // malloc supplies alignment suitable for a uint64_t object
    *value = UINT64_C(0x123456789abcdef0);
    free(value);

    // INTENTIONAL UB: the foreign wide read follows the completed release
    const uint64_t stale = lb_wide_probe(value);
    printf("stale=%" PRIu64 "\n", stale);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads an aligned word after its allocation has been released
///
/// # Safety
/// No valid call exists because this case intentionally reads released storage
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_wide_probe(value: *mut u64) -> u64 {
    // SAFETY: intentionally violated to exercise the foreign use after free
    unsafe { *value }
}
*/
