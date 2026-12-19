// Three cleanup requests name two objects, so Rust selects the first request per object

#include <stdint.h>
#include <stdlib.h>

extern uint32_t release_mask(uint8_t *const *requests);

int main(void) {
    uint8_t *left = malloc(1);
    uint8_t *right = malloc(1);
    if (!left || !right) abort();
    uint8_t *requests[] = {left, right, left};

    // Classify every alias while both allocations are still alive
    uint32_t mask = release_mask(requests);
    if (mask != 3) abort();
    for (uint32_t i = 0; i < 3; ++i) {
        if (mask & (1u << i)) free(requests[i]);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized pointers to live objects
#[unsafe(no_mangle)]
pub unsafe extern "C" fn release_mask(requests: *const *mut u8) -> u32 {
    // SAFETY: none of the requested releases occurs until the mask is complete
    let items = unsafe { std::slice::from_raw_parts(requests, 3) };
    let mut mask = 0;
    for (i, item) in items.iter().enumerate() {
        if !items[..i].contains(item) {
            mask |= 1 << i;
        }
    }
    mask
}
*/
