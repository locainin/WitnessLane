// A pinned page survives a cache flush until its final reader finishes

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void whitespace(uint8_t *base);
extern void unpin(uint8_t *page);

int main(void) {
    const uint8_t input[] = {65, 32, 32, 66, 32, 32, 32, 67};
    const uint8_t expected[] = {65, 32, 66, 32, 67, 0, 0, 0};

    uint8_t *page = malloc(8 + 1);
    if (!page) abort();
    page[0] = 1;
    memcpy(page + 1, input, 8);
    ++page[0];
    unpin(page);
    whitespace(page + 1);
    if (memcmp(page + 1, expected, 8) != 0) abort();
    unpin(page);
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn free(base: *mut c_void);
}

/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn whitespace(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Collapse adjacent spaces and clear the unused tail
    let mut used = 0;
    for i in 0..data.len() {
        if data[i] != b' ' || used == 0 || data[used - 1] != b' ' {
            data[used] = data[i];
            used += 1;
        }
    }
    data[used..].fill(0);
}

/// # Safety
/// The caller gives up one outstanding claim on a live malloc page
#[unsafe(no_mangle)]
pub unsafe extern "C" fn unpin(page: *mut u8) {
    // SAFETY: the count is positive and only the last reader frees the page
    unsafe {
        let remaining = page.read() - 1;
        if remaining == 0 {
            free(page.cast());
        } else {
            page.write(remaining);
        }
    }
}
*/
