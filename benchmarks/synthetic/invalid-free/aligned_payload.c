// The payload starts at an aligned offset after a header and C frees the cursor

#include <stdint.h>
#include <stdlib.h>
#include <signal.h>

extern uint8_t *route(uint8_t *packet);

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
    uint8_t *cursor = route(packet);
    // INTENTIONAL UB: only the original allocation base may be freed
    free(cursor);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies 32 live bytes and a header length of seven
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(packet: *mut u8) -> *mut u8 {
    // SAFETY: the caller supplies 32 live bytes and a header length of seven
    unsafe { packet.add((packet.read() as usize + 1) * 2) }
}
*/
