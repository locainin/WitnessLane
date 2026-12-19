// A cleanup batch contains two aliases of the first owner

#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern void route(uint8_t *packet);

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
    // INTENTIONAL UB: the second batch entry repeats the first release
    uint8_t *batch[] = {packet, packet};
    for (int i = 0; i < 2; ++i) route(batch[i]);
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn free(packet: *mut std::ffi::c_void);
}

/// # Safety
/// Each batch item must own a distinct live libc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) {
    // SAFETY: each batch item must own a distinct live libc allocation
    unsafe { free(packet.cast()) }
}
*/
