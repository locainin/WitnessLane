// The receiver consumes accepted jobs while the sender retires rejected jobs

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void balance(uint8_t *base);
extern uint8_t submit(uint8_t *job, size_t available);

int main(void) {
    const uint8_t input[] = {7, 11, 5, 0, 4};
    const uint8_t expected[] = {7, 18, 23, 23, 27};

    for (size_t available = 0; available < 2; ++available) {
        uint8_t *job = malloc(5);
        if (!job) abort();
        memcpy(job, input, 5);
        balance(job);
        if (memcmp(job, expected, 5) != 0) abort();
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
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn balance(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Apply deposits in order to obtain running account balances
    for i in 1..data.len() {
        data[i] += data[i - 1];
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
