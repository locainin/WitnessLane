// A transfer into an occupied destination fails without consuming either owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void receipt(uint8_t *base);
extern uint8_t move_if_empty(uint8_t **source, uint8_t **target);

int main(void) {
    const uint8_t input[] = {2, 23, 5, 4, 0, 19};
    const uint8_t expected[] = {2, 46, 5, 20, 0, 0};

    uint8_t *source = malloc(6);
    if (!source) abort();
    uint8_t *target = malloc(6);
    if (!target) abort();
    memcpy(source, input, 6);
    memcpy(target, input, 6);
    if (move_if_empty(&source, &target)) abort();
    receipt(target);
    if (memcmp(target, expected, 6) != 0) abort();
    free(target);
    target = NULL;
    if (!move_if_empty(&source, &target) || source || !target) abort();
    receipt(target);
    if (memcmp(target, expected, 6) != 0) abort();
    free(target);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn receipt(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Compute line totals from quantity and unit price
    for line in data.chunks_exact_mut(2) {
        line[1] *= line[0];
    }
}

/// # Safety
/// Both slots are distinct and writable and each nonnull slot owns its record
#[unsafe(no_mangle)]
pub unsafe extern "C" fn move_if_empty(source: *mut *mut u8, target: *mut *mut u8) -> u8 {
    // SAFETY: the move fills only an empty slot and clears the previous owner
    unsafe {
        if !target.read().is_null() || source.read().is_null() {
            return 0;
        }
        target.write(source.replace(std::ptr::null_mut()));
    }
    1
}
*/
