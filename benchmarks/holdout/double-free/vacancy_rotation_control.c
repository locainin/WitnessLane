// A transfer into an occupied destination fails without consuming either owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rotation(uint8_t *base);
extern uint8_t move_if_empty(uint8_t **source, uint8_t **target);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    uint8_t *source = malloc(5);
    if (!source) abort();
    uint8_t *target = malloc(5);
    if (!target) abort();
    memcpy(source, input, 5);
    memcpy(target, input, 5);
    if (move_if_empty(&source, &target)) abort();
    rotation(target);
    if (memcmp(target, expected, 5) != 0) abort();
    free(target);
    target = NULL;
    if (!move_if_empty(&source, &target) || source || !target) abort();
    rotation(target);
    if (memcmp(target, expected, 5) != 0) abort();
    free(target);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rotation(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Advance the duty roster by one shift
    data.rotate_left(1);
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
