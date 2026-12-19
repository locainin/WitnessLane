// A transfer into an occupied destination fails without consuming either owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void permissions(uint8_t *base);
extern uint8_t move_if_empty(uint8_t **source, uint8_t **target);

int main(void) {
    const uint8_t input[] = {0, 1, 6, 127, 255, 64};
    const uint8_t expected[] = {0, 1, 2, 7, 8, 1};

    uint8_t *source = malloc(6);
    if (!source) abort();
    uint8_t *target = malloc(6);
    if (!target) abort();
    memcpy(source, input, 6);
    memcpy(target, input, 6);
    if (move_if_empty(&source, &target)) abort();
    permissions(target);
    if (memcmp(target, expected, 6) != 0) abort();
    free(target);
    target = NULL;
    if (!move_if_empty(&source, &target) || source || !target) abort();
    permissions(target);
    if (memcmp(target, expected, 6) != 0) abort();
    free(target);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn permissions(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Count enabled permission bits per record
    for mask in data {
        *mask = mask.count_ones() as u8;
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
