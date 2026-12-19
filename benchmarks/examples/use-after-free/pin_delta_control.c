// A pinned page survives a cache flush until its final reader finishes

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void delta(uint8_t *base);
extern void unpin(uint8_t *page);

int main(void) {
    const uint8_t input[] = {4, 6, 6, 10, 19, 22};
    const uint8_t expected[] = {4, 2, 0, 4, 9, 3};

    uint8_t *page = malloc(6 + 1);
    if (!page) abort();
    page[0] = 1;
    memcpy(page + 1, input, 6);
    ++page[0];
    unpin(page);
    delta(page + 1);
    if (memcmp(page + 1, expected, 6) != 0) abort();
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
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn delta(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Convert cumulative meter readings to increments, keeping the initial reading
    for i in (1..data.len()).rev() {
        data[i] -= data[i - 1];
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
