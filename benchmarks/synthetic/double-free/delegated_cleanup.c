// Cleanup is repeated after Rust hands ownership back to C

#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern void route(uint8_t *packet);

void retire(uint8_t *packet) {
    free(packet);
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
    route(packet);
    // INTENTIONAL UB: the caller repeats the release made by the callback
    free(packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn retire(packet: *mut u8);
}

/// # Safety
/// The caller transfers the live allocation to the callback
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: the caller transfers the live allocation to the callback
    unsafe { retire(packet) }
}
*/
