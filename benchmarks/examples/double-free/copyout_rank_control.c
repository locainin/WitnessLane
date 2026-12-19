// The consumer copies out the result before destroying the transferred record

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void consume(uint8_t *record, uint8_t *output);

int main(void) {
    const uint8_t input[] = {80, 13, 32, 13, 77, 21};
    const uint8_t expected[] = {13, 13, 21, 32, 77, 80};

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
pub unsafe extern "C" fn rank(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Order finish times from fastest to slowest, retaining ties
    data.sort_unstable();
}

/// # Safety
/// The caller transfers an initialized 6-byte malloc record and lends 6 separate output bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn consume(record: *mut u8, output: *mut u8) {
    // SAFETY: the unique owner completes both operations before returning the allocation
    unsafe {
        rank(record);
        record.copy_to_nonoverlapping(output, 6);
        free(record.cast());
    }
}
*/
