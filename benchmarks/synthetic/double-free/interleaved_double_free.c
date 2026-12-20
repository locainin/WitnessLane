// Interleaves two allocations before repeating one generation's release
// Keeps both aliases and both allocation lineages local to the host

#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t lb_interleave_touch(uint8_t *value);

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // Preserve completed recorder writes after allocator rejection
    _Exit(EXIT_SUCCESS);
}

int main(void) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return EXIT_FAILURE;

    uint8_t *first = malloc(16);
    if (first == NULL) return EXIT_FAILURE;
    uint8_t *second = calloc(16, 1);
    if (second == NULL) {
        free(first);
        return EXIT_FAILURE;
    }

    *first = UINT8_C(79);
    *second = UINT8_C(83);
    uint8_t *old_alias = first;
    const uint32_t first_live = lb_interleave_touch(first);
    const uint32_t second_live = lb_interleave_touch(second);
    if (first_live != UINT32_C(79) || second_live != UINT32_C(83)) {
        free(first);
        free(second);
        return EXIT_FAILURE;
    }

    // Release the other generation between the two attempts on first
    free(first);
    free(second);
    // INTENTIONAL UB: old_alias still names the first released generation
    free(old_alias);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Reads one live byte without retaining its pointer
///
/// # Safety
/// `value` must name one initialized live byte
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_interleave_touch(value: *mut u8) -> u32 {
    // SAFETY: both host calls occur before either release
    u32::from(unsafe { *value })
}
*/
