// The factory reclaims its own allocation after lending it to a foreign editor

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void uppercase(uint8_t *base);
extern uint8_t *create_record(void);
extern void destroy_record(uint8_t *record);

int main(void) {
    const uint8_t input[] = {97, 98, 47, 88, 55, 122};
    const uint8_t expected[] = {65, 66, 47, 88, 55, 90};

    uint8_t *record = create_record();
    if (!record) abort();
    memcpy(record, input, 6);
    uppercase(record);
    if (memcmp(record, expected, 6) != 0) abort();
    destroy_record(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn uppercase(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize lowercase letters while preserving digits and separators
    data.make_ascii_uppercase();
}

#[unsafe(no_mangle)]
pub extern "C" fn create_record() -> *mut u8 {
    Box::into_raw(Box::new([0u8; 6])).cast()
}

/// # Safety
/// The caller returns a unique pointer received from create_record exactly once
#[unsafe(no_mangle)]
pub unsafe extern "C" fn destroy_record(record: *mut u8) {
    // SAFETY: reconstruct the original boxed array with its exact allocation layout
    drop(unsafe { Box::from_raw(record.cast::<[u8; 6]>()) });
}
*/
