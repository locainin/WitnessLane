// The caller treats a consuming balance calculation as a borrowing operation

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void consume(uint8_t *record, uint8_t *output);

int main(void) {
    const uint8_t input[] = {7, 11, 5, 0, 4};
    const uint8_t expected[] = {7, 18, 23, 23, 27};

    uint8_t *record = malloc(5);
    if (!record) abort();
    memcpy(record, input, 5);
    uint8_t result[5];
    consume(record, result);
    if (memcmp(result, expected, 5) != 0) abort();
    // INTENTIONAL UB: consume already released the input after copying out the balances
    free(record);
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
/// The caller transfers an initialized 5-byte malloc record and lends 5 separate output bytes
#[unsafe(no_mangle)]
pub unsafe extern "C" fn consume(record: *mut u8, output: *mut u8) {
    // SAFETY: both operations finish before the consumer releases the record
    unsafe {
        balance(record);
        record.copy_to_nonoverlapping(output, 5);
        free(record.cast());
    }
}
*/
