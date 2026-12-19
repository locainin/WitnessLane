// The second request reads an uncleared owner slot

#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern void route(uint8_t **slot);

void dispose(uint8_t **slot) {
    if (!*slot) return;
    free(*slot);
}

static void stop_after_rejection(int code) {
    (void)code;
    // Leave the failed allocator operation in the recording
    _Exit(EXIT_SUCCESS);
}

int main(void) {
    if (signal(SIGABRT, stop_after_rejection) == SIG_ERR) return EXIT_FAILURE;
    uint8_t *packet = malloc(32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    route(&packet);
    // INTENTIONAL UB: the slot still contains a released pointer
    route(&packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn dispose(slot: *mut *mut u8);
}

/// # Safety
/// The caller keeps the slot live while C performs cleanup
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(slot: *mut *mut u8) {
    // SAFETY: the caller keeps the slot live while C performs cleanup
    unsafe { dispose(slot) }
}
*/
