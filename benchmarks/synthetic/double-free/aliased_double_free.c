// Releases one allocation twice through two local pointer names
// Calls Rust while the allocation is still valid to preserve mixed execution
// Keeps both release attempts in the allocating language

#include <stdint.h>
#include <signal.h>
#include <stdlib.h>

extern uint32_t lb_double_touch(uint8_t *value);

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // _Exit retains completed recorder writes without returning into corrupted state
    _Exit(EXIT_SUCCESS);
}

int main(void) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return EXIT_FAILURE;

    uint8_t *primary = malloc(sizeof(*primary));
    if (primary == NULL) return EXIT_FAILURE;
    *primary = UINT8_C(0x57);

    // The alias retains the same allocation generation
    uint8_t *release_alias = primary;
    const uint32_t touched = lb_double_touch(primary);
    if (touched == 0) return EXIT_FAILURE;

    free(primary);
    // INTENTIONAL UB: release_alias still names the completed generation
    free(release_alias);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Updates one live scalar and returns its new value
///
/// # Safety
/// `value` must name one live writable byte with an exclusive borrow
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_double_touch(value: *mut u8) -> u32 {
    // SAFETY: the first caller invokes this before either release
    let current = unsafe { *value };
    let updated = current.wrapping_mul(33).wrapping_add(17);
    // SAFETY: the caller retains exclusive access during this call
    unsafe { *value = updated };
    u32::from(updated)
}
*/
