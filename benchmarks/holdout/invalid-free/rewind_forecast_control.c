// The destructor backs up over a fixed tag to recover the original allocation base

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void forecast(uint8_t *base);
extern void retire(uint8_t *payload);

int main(void) {
    const uint8_t input[] = {4, 0, 0, 7, 0, 1, 0};
    const uint8_t expected[] = {4, 4, 4, 7, 7, 1, 1};

    uint8_t *base = malloc(7 + 1);
    if (!base) abort();
    base[0] = 0xa7;
    uint8_t *payload = base + 1;
    memcpy(payload, input, 7);
    forecast(payload);
    if (memcmp(payload, expected, 7) != 0) abort();
    retire(payload);
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn free(base: *mut c_void);
}

/// # Safety
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn forecast(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Propagate the most recent forecast into missing time slots
    let mut last = 0;
    for entry in data {
        if *entry == 0 {
            *entry = last;
        } else {
            last = *entry;
        }
    }
}

/// # Safety
/// The caller transfers the unique payload pointer one byte into a tagged malloc allocation
#[unsafe(no_mangle)]
pub unsafe extern "C" fn retire(payload: *mut u8) {
    // SAFETY: the initialized tag sits at the original allocation base
    unsafe {
        let base = payload.sub(1);
        assert_eq!(base.read(), 0xa7);
        free(base.cast());
    }
}
*/
