// The cache drops its last claim before the reader tests the amplified sample for clipping

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gain(uint8_t *base);
extern void unpin(uint8_t *page);

int main(void) {
    const uint8_t input[] = {0, 3, 127, 128, 177, 250};
    const uint8_t expected[] = {0, 6, 254, 255, 255, 255};

    uint8_t *page = malloc(6 + 1);
    if (!page) abort();
    page[0] = 1;
    memcpy(page + 1, input, 6);
    gain(page + 1);
    if (memcmp(page + 1, expected, 6) != 0) abort();
    unpin(page);
    // INTENTIONAL UB: the reader never pinned the page
    volatile int clipped = page[4] == UINT8_MAX;
    (void)clipped;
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
pub unsafe extern "C" fn gain(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Double sample amplitude with saturation at the byte limit
    for sample in data {
        *sample = sample.saturating_mul(2);
    }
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
