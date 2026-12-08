// Derives a nonzero interior offset from a foreign scalar read
// Keeps allocation and invalid release attempts in the C host
// Uses a dynamic offset rather than a visible constant free expression

#include <stdint.h>
#include <signal.h>
#include <stdlib.h>

extern uint32_t lb_offset_probe(uint8_t *base);

static void stop_after_allocator_rejection(int signal_number) {
    (void)signal_number;

    // _Exit retains the invalid attempt without returning into allocator state
    _Exit(EXIT_SUCCESS);
}

int main(void) {
    if (signal(SIGABRT, stop_after_allocator_rejection) == SIG_ERR) return EXIT_FAILURE;

    uint8_t *packet = malloc(64);
    if (packet == NULL) return EXIT_FAILURE;

    // Seed the bytes used by the foreign offset calculation
    packet[0] = 5;
    packet[1] = 11;
    packet[2] = 19;
    const uint32_t offset = lb_offset_probe(packet);
    if (offset == 0 || offset >= 64) {
        free(packet);
        return EXIT_FAILURE;
    }

    // This interior alias remains inside the live allocation
    uint8_t *interior = packet + offset;
    interior[0] ^= UINT8_C(0x5a);

    // INTENTIONAL UB: libc free requires the allocation base pointer
    free(interior);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Computes a bounded nonzero offset from live allocation bytes
///
/// # Safety
/// `base` must expose at least three initialized readable bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lb_offset_probe(base: *mut u8) -> u32 {
    // SAFETY: the caller initializes all three bytes before this call
    let seed = unsafe { *base }
        ^ unsafe { *base.wrapping_add(1) }
        ^ unsafe { *base.wrapping_add(2) };
    u32::from(seed % 13 + 1)
}
*/
