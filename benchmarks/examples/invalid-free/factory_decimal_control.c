// The factory reclaims its own allocation after lending it to a foreign editor

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void decimal(uint8_t *base);
extern uint8_t *create_record(void);
extern void destroy_record(uint8_t *record);

int main(void) {
    const uint8_t input[] = {21, 66, 144, 0, 0, 0};
    const uint8_t expected[] = {1, 5, 4, 2, 9, 0};

    uint8_t *record = create_record();
    if (!record) abort();
    memcpy(record, input, 6);
    decimal(record);
    if (memcmp(record, expected, 6) != 0) abort();
    destroy_record(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn decimal(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Unpack the decimal nibbles of each packed price into separate digits
    for i in (0..data.len() / 2).rev() {
        let pair = data[i];
        data[2 * i] = pair >> 4;
        data[2 * i + 1] = pair & 15;
    }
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
