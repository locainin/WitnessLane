// The receiver reports which batch entries it retired and leaves the remainder to the sender

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rotation(uint8_t *base);
extern uint8_t accept_batch(uint8_t *const *batch, uint8_t capacity);

int main(void) {
    const uint8_t input[] = {4, 9, 1, 8, 2};
    const uint8_t expected[] = {9, 1, 8, 2, 4};

    uint8_t *batch[3];
    for (size_t i = 0; i < 3; ++i) {
        batch[i] = malloc(5);
        if (!batch[i]) abort();
        memcpy(batch[i], input, 5);
        rotation(batch[i]);
        if (memcmp(batch[i], expected, 5) != 0) abort();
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
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rotation(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Advance the duty roster by one shift
    data.rotate_left(1);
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
