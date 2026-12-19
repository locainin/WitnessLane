// Both cleanup paths use the same slot and only the first can take its owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void balance(uint8_t *base);
extern void dispose(uint8_t **slot);

int main(void) {
    const uint8_t input[] = {7, 11, 5, 0, 4};
    const uint8_t expected[] = {7, 18, 23, 23, 27};

    uint8_t *entry = malloc(5);
    if (!entry) abort();
    memcpy(entry, input, 5);
    balance(entry);
    if (memcmp(entry, expected, 5) != 0) abort();
    dispose(&entry);
    if (entry) abort();
    dispose(&entry);
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn free(base: *mut c_void);
}

/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn balance(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Apply deposits in order to obtain running account balances
    for i in 1..data.len() {
        data[i] += data[i - 1];
    }
}

/// # Safety
/// The caller grants exclusive access to a null slot or a unique malloc owner
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dispose(slot: *mut *mut u8) {
    // SAFETY: replacing the slot transfers ownership before any release
    unsafe {
        let owned = slot.replace(std::ptr::null_mut());
        if !owned.is_null() {
            free(owned.cast());
        }
    }
}
*/
