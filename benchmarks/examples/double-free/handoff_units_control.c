// The receiver consumes accepted jobs while the sender retires rejected jobs

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void units(uint8_t *base);
extern uint8_t submit(uint8_t *job, size_t available);

int main(void) {
    const uint8_t input[] = {65, 0, 125, 0, 59, 0};
    const uint8_t expected[] = {1, 5, 2, 5, 0, 59};

    for (size_t available = 0; available < 2; ++available) {
        uint8_t *job = malloc(6);
        if (!job) abort();
        memcpy(job, input, 6);
        units(job);
        if (memcmp(job, expected, 6) != 0) abort();
        if (!submit(job, available)) free(job);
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
/// The caller transfers a unique malloc allocation if the queue has capacity
#[unsafe(no_mangle)]
pub unsafe extern "C" fn submit(job: *mut u8, available: usize) -> u8 {
    if available == 0 {
        return 0;
    }
    // SAFETY: the sender will skip its cleanup on success
    unsafe {
        free(job.cast());
    }
    1
}
*/
