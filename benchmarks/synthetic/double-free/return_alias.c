// The caller releases the returned pointer and its original alias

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
    uint8_t *packet = calloc(1, 32);
    if (!packet) abort();
    packet[0] = 7;
    packet[7] = 35;
    uint8_t *returned = route(packet);
    free(returned);
    // INTENTIONAL UB: both names refer to one allocation
    free(packet);
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn route(packet: *mut u8) -> *mut u8 {
    packet
}
*/
