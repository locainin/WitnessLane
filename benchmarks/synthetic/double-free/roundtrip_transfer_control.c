// The callback consumes the allocation and clears the shared ownership slot

#include <stdint.h>
#include <stdlib.h>

extern uint32_t route(uint8_t **base);

uint32_t inspect(uint8_t **base) {
    uint32_t value = (*base)[1];
    free(*base);
    *base = NULL;
    return value;
}

int main(void) {
    uint8_t *buffer = malloc(2);
    if (!buffer) abort();
    buffer[0] = 3;
    buffer[1] = 19;
    uint32_t value = route(&buffer);
    if (buffer != NULL) abort();
    return value == 19 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
unsafe extern "C" {
    fn inspect(base: *mut *mut u8) -> u32;
}

/// # Safety
/// The caller supplies the unique owner slot of a live two-byte allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(base: *mut *mut u8) -> u32 {
    // SAFETY: the callback consumes the allocation and clears the shared ownership slot
    unsafe { inspect(base) }
}
*/
