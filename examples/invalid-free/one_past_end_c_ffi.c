// Derives the allocation size from a live Rust scalar read
// Releases the legal one-past pointer instead of the allocation base

#include <signal.h>
#include <stdint.h>
#include <stdlib.h>

enum { PACKET_SIZE = 48 };

extern uint32_t lb_one_past_offset(uint8_t *base);

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // Preserve the recorded invalid attempt after libc rejects it
    _Exit(EXIT_SUCCESS);
}

int main(void) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return EXIT_FAILURE;

    uint8_t *packet = malloc(PACKET_SIZE);
    if (packet == NULL) return EXIT_FAILURE;

    // The foreign calculation depends on initialized live bytes
    packet[0] = UINT8_C(0x2d);
    packet[1] = UINT8_C(0x91);
    const uint32_t offset = lb_one_past_offset(packet);
    if (offset != PACKET_SIZE) {
        free(packet);
        return EXIT_FAILURE;
    }

    // Forming one-past is legal but passing it to free is not
    uint8_t *one_past = packet + offset;
    // INTENTIONAL UB: libc free requires the original allocation base
    free(one_past);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Derives the exact packet extent from two initialized bytes
///
/// # Safety
/// `base` must expose at least two live readable bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_one_past_offset(base: *mut u8) -> u32 {
    // SAFETY: the host initializes both bytes before this call
    let mask = unsafe { *base } ^ unsafe { *base.add(1) };
    u32::from(mask ^ mask) + 48
}
*/
