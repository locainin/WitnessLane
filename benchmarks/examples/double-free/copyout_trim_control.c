// The consumer copies out the result before destroying the transferred record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void consume(uint8_t *record, uint8_t *output);

int main(void) {
    const uint8_t input[] = {30, 0, 16, 13, 19, 80};
    const uint8_t expected[] = {14, 0, 0, 0, 3, 64};

    uint8_t *record = malloc(6);
    if (!record) abort();
    memcpy(record, input, 6);
    uint8_t result[6];
    consume(record, result);
    if (memcmp(result, expected, 6) != 0) abort();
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
/// The caller transfers an initialized 6-byte malloc record and lends 6 separate output bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn consume(record: *mut u8, output: *mut u8) {
    // SAFETY: the unique owner completes both operations before returning the allocation
    unsafe {
        trim(record);
        record.copy_to_nonoverlapping(output, 6);
        free(record.cast());
    }
}
*/
