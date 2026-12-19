// Both cleanup paths use the same slot and only the first can take its owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rank(uint8_t *base);
extern void dispose(uint8_t **slot);

int main(void) {
    const uint8_t input[] = {80, 13, 32, 13, 77, 21};
    const uint8_t expected[] = {13, 13, 21, 32, 77, 80};

    uint8_t *entry = malloc(6);
    if (!entry) abort();
    memcpy(entry, input, 6);
    rank(entry);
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
pub unsafe extern "C" fn rank(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Order finish times from fastest to slowest, retaining ties
    data.sort_unstable();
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
