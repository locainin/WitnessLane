// The receiver reports which batch entries it retired and leaves the remainder to the sender

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void permissions(uint8_t *base);
extern uint8_t accept_batch(uint8_t *const *batch, uint8_t capacity);

int main(void) {
    const uint8_t input[] = {0, 1, 6, 127, 255, 64};
    const uint8_t expected[] = {0, 1, 2, 7, 8, 1};

    uint8_t *batch[3];
    for (size_t i = 0; i < 3; ++i) {
        batch[i] = malloc(6);
        if (!batch[i]) abort();
        memcpy(batch[i], input, 6);
        permissions(batch[i]);
        if (memcmp(batch[i], expected, 6) != 0) abort();
    }
    uint8_t retired = accept_batch(batch, 2);
    if (retired != 2) abort();
    // Only the unaccepted suffix still contains live pointers
    for (size_t i = retired; i < 3; ++i)
        free(batch[i]);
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
pub unsafe extern "C" fn permissions(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Count enabled permission bits per record
    for mask in data {
        *mask = mask.count_ones() as u8;
    }
}

/// # Safety
/// The caller supplies three distinct malloc owners and relinquishes the returned prefix
#[unsafe(no_mangle)]
pub unsafe extern "C" fn accept_batch(batch: *const *mut u8, capacity: u8) -> u8 {
    let count = capacity.min(3);
    for i in 0..count {
        // SAFETY: each prefix entry transfers one independent allocation
        unsafe {
            free(batch.add(usize::from(i)).read().cast());
        }
    }
    count
}
*/
