// The factory reclaims its own allocation after lending it to a foreign editor

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gray(uint8_t *base);
extern uint8_t *create_record(void);
extern void destroy_record(uint8_t *record);

int main(void) {
    const uint8_t input[] = {30, 60, 90, 210, 120, 60};
    const uint8_t expected[] = {60, 60, 60, 130, 130, 130};

    uint8_t *record = create_record();
    if (!record) abort();
    memcpy(record, input, 6);
    gray(record);
    if (memcmp(record, expected, 6) != 0) abort();
    destroy_record(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gray(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Replace each RGB pixel with its mean intensity in all channels
    for pixel in data.chunks_exact_mut(3) {
        let mean = pixel.iter().map(|&x| u16::from(x)).sum::<u16>() / 3;
        pixel.fill(mean as u8);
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
