// Rust installs the incoming cache entry and returns only the evicted owner

#include <stdint.h>
#include <stdlib.h>

extern uint8_t *install(uint8_t **slot, uint8_t *incoming);

int main(void) {
    uint8_t *slot = malloc(1);
    uint8_t *fresh = malloc(1);
    if (!slot || !fresh) abort();
    *slot = 13;
    *fresh = 29;

    uint8_t *evicted = install(&slot, fresh);
    if (evicted == slot || *evicted != 13) abort();
    free(evicted);

    // The slot owns the replacement through cache shutdown
    if (*slot != 29) abort();
    free(slot);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The writable slot owns one entry and the incoming entry has a distinct owner
#[unsafe(no_mangle)]
pub unsafe extern "C" fn install(slot: *mut *mut u8, incoming: *mut u8) -> *mut u8 {
    // SAFETY: replacing the pointer moves ownership of the old entry to the caller
    unsafe { slot.replace(incoming) }
}
*/
