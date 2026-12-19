// The destructor backs up over a fixed tag to recover the original allocation base

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void channels(uint8_t *base);
extern void retire(uint8_t *payload);

int main(void) {
    const uint8_t input[] = {1, 10, 2, 20, 3, 30};
    const uint8_t expected[] = {1, 2, 3, 10, 20, 30};

    uint8_t *base = malloc(6 + 1);
    if (!base) abort();
    base[0] = 0xa7;
    uint8_t *payload = base + 1;
    memcpy(payload, input, 6);
    channels(payload);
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
pub unsafe extern "C" fn channels(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Separate interleaved stereo samples into left and right planes
    let stereo = *data;
    let (left, right) = data.split_at_mut(stereo.len() / 2);
    for (i, frame) in stereo.chunks_exact(2).enumerate() {
        left[i] = frame[0];
        right[i] = frame[1];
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
