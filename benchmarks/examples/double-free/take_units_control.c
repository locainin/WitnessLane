// Both cleanup paths use the same slot and only the first can take its owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void units(uint8_t *base);
extern void dispose(uint8_t **slot);

int main(void) {
    const uint8_t input[] = {65, 0, 125, 0, 59, 0};
    const uint8_t expected[] = {1, 5, 2, 5, 0, 59};

    uint8_t *entry = malloc(6);
    if (!entry) abort();
    memcpy(entry, input, 6);
    units(entry);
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
pub unsafe extern "C" fn units(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Split a duration in seconds into minutes and seconds per record
    for record in data.chunks_exact_mut(2) {
        record[1] = record[0] % 60;
        record[0] /= 60;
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
