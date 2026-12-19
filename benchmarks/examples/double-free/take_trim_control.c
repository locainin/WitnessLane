// Both cleanup paths use the same slot and only the first can take its owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void trim(uint8_t *base);
extern void dispose(uint8_t **slot);

int main(void) {
    const uint8_t input[] = {30, 0, 16, 13, 19, 80};
    const uint8_t expected[] = {14, 0, 0, 0, 3, 64};

    uint8_t *entry = malloc(6);
    if (!entry) abort();
    memcpy(entry, input, 6);
    trim(entry);
    if (memcmp(entry, expected, 6) != 0) abort();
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
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn trim(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Subtract the black level from each intensity without underflow
    for pixel in data {
        *pixel = pixel.saturating_sub(16);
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
