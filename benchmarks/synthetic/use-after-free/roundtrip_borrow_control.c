// The owner releases the buffer only after the nested borrow returns

#include <stdint.h>
#include <stdlib.h>

extern uint32_t route(uint8_t *base);

uint32_t inspect(uint8_t *base) {
    return base[0] + base[1];
}

int main(void) {
    uint8_t *buffer = malloc(2);
    if (!buffer) abort();
    buffer[0] = 3;
    buffer[1] = 19;
    uint32_t value = route(buffer);
    free(buffer);
    return value == 41 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Rust code
/*
unsafe extern "C" {
    fn inspect(base: *mut u8) -> u32;
}

/// # Safety
/// The caller supplies the base of a live two-byte allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn route(base: *mut u8) -> u32 {
    // SAFETY: the owner releases the buffer only after the nested borrow returns
    unsafe { inspect(base) + u32::from(base.add(1).read()) }
}
*/
