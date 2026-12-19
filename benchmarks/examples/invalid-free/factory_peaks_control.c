// The factory reclaims its own allocation after lending it to a foreign editor

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void peaks(uint8_t *base);
extern uint8_t *create_record(void);
extern void destroy_record(uint8_t *record);

int main(void) {
    const uint8_t input[] = {1, 7, 2, 4, 4, 1, 6, 0};
    const uint8_t expected[] = {0, 1, 0, 0, 0, 0, 1, 0};

    uint8_t *record = create_record();
    if (!record) abort();
    memcpy(record, input, 8);
    peaks(record);
    if (memcmp(record, expected, 8) != 0) abort();
    destroy_record(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peaks(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mark strict local maxima, excluding the endpoints
    let original = *data;
    data.fill(0);
    for (i, window) in original.windows(3).enumerate() {
        data[i + 1] = u8::from(window[1] > window[0] && window[1] > window[2]);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn create_record() -> *mut u8 {
    Box::into_raw(Box::new([0u8; 8])).cast()
}

/// # Safety
/// The caller returns a unique pointer received from create_record exactly once
#[unsafe(no_mangle)]
pub unsafe extern "C" fn destroy_record(record: *mut u8) {
    // SAFETY: reconstruct the original boxed array with its exact allocation layout
    drop(unsafe { Box::from_raw(record.cast::<[u8; 8]>()) });
}
*/
