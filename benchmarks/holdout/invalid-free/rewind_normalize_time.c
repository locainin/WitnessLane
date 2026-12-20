// The destructor verifies the tag but forgets to adjust the release address

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void normalize_time(uint8_t *base);
extern void retire(uint8_t *payload);

int main(void) {
    const uint8_t input[] = {23, 75, 13, 15, 9, 122};
    const uint8_t expected[] = {0, 15, 13, 15, 11, 2};

    uint8_t *base = malloc(6 + 1);
    if (!base) abort();
    base[0] = 0xa7;
    uint8_t *payload = base + 1;
    memcpy(payload, input, 6);
    normalize_time(payload);
    if (memcmp(payload, expected, 6) != 0) abort();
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
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn normalize_time(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Normalize minute overflow in a sequence of hour and minute pairs
    for time in data.chunks_exact_mut(2) {
        time[0] = (time[0] + time[1] / 60) % 24;
        time[1] %= 60;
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
        // INTENTIONAL UB: the tagged record starts one byte before the payload
        free(payload.cast());
    }
}
*/
