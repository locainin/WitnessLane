// The sender uses the rejection cleanup path for accepted jobs as well

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void trim(uint8_t *base);
extern uint8_t submit(uint8_t *job, size_t available);

int main(void) {
    const uint8_t input[] = {30, 0, 16, 13, 19, 80};
    const uint8_t expected[] = {14, 0, 0, 0, 3, 64};

    for (size_t available = 0; available < 2; ++available) {
        uint8_t *job = malloc(6);
        if (!job) abort();
        memcpy(job, input, 6);
        trim(job);
        if (memcmp(job, expected, 6) != 0) abort();
        uint8_t accepted = submit(job, available);
        if (accepted != available) abort();
        // INTENTIONAL UB: the receiver consumed the second job
        free(job);
    }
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
/// The caller transfers a unique malloc allocation if the queue has capacity
#[unsafe(no_mangle)]
pub unsafe extern "C" fn submit(job: *mut u8, available: usize) -> u8 {
    if available == 0 {
        return 0;
    }
    // SAFETY: accepting a live job transfers its ownership to this function
    unsafe {
        free(job.cast());
    }
    1
}
*/
