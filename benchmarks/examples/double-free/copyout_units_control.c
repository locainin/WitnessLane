// The consumer copies out the result before destroying the transferred record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void consume(uint8_t *record, uint8_t *output);

int main(void) {
    const uint8_t input[] = {65, 0, 125, 0, 59, 0};
    const uint8_t expected[] = {1, 5, 2, 5, 0, 59};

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
/// The caller transfers an initialized 6-byte malloc record and lends 6 separate output bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn consume(record: *mut u8, output: *mut u8) {
    // SAFETY: the unique owner completes both operations before returning the allocation
    unsafe {
        units(record);
        record.copy_to_nonoverlapping(output, 6);
        free(record.cast());
    }
}
*/
