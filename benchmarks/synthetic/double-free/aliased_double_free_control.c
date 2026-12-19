// Release one allocation through its alias exactly once

#include <stdint.h>
#include <stdlib.h>

extern uint32_t lb_double_touch(uint8_t *value);

int main(void) {
    uint8_t *primary = malloc(sizeof(*primary));
    if (primary == NULL) return EXIT_FAILURE;
    *primary = UINT8_C(0x57);

    // The alias retains the same allocation generation
    uint8_t *release_alias = primary;
    const uint32_t touched = lb_double_touch(primary);
    free(release_alias);
    return touched == 0 ? EXIT_FAILURE : EXIT_SUCCESS;
}

// Rust code
/*
/// Updates one live scalar and returns its new value
///
/// # Safety
/// `value` must name one live writable byte with an exclusive borrow
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_double_touch(value: *mut u8) -> u32 {
    // SAFETY: the first caller invokes this before the release
    let current = unsafe { *value };
    let updated = current.wrapping_mul(33).wrapping_add(17);
    // SAFETY: the caller retains exclusive access during this call
    unsafe { *value = updated };
    u32::from(updated)
}
*/
