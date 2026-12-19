// The owner drains a pending callback before releasing its input

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void schedule(void (**pending)(uint8_t *));

int main(void) {
    const uint8_t input[] = {0, 3, 127, 128, 177, 250};
    const uint8_t expected[] = {0, 6, 254, 255, 255, 255};

    uint8_t *record = malloc(6);
    if (!record) abort();
    memcpy(record, input, 6);
    void (*pending)(uint8_t *) = NULL;
    schedule(&pending);
    if (!pending) abort();
    pending(record);
    pending = NULL;
    if (memcmp(record, expected, 6) != 0) abort();
    free(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gain(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Double sample amplitude with saturation at the byte limit
    for sample in data {
        *sample = sample.saturating_mul(2);
    }
}

/// # Safety
/// The caller provides a writable slot for one function pointer
#[unsafe(no_mangle)]
pub unsafe extern "C" fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>) {
    // SAFETY: the destination slot belongs to the waiting dispatcher
    unsafe {
        pending.write(Some(gain));
    }
}
*/
