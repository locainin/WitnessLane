// The owner drains a pending callback before releasing its input

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void schedule(void (**pending)(uint8_t *));

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8};
    const uint8_t expected[] = {4, 3, 2, 1, 8, 7, 6, 5};

    uint8_t *record = malloc(8);
    if (!record) abort();
    memcpy(record, input, 8);
    void (*pending)(uint8_t *) = NULL;
    schedule(&pending);
    if (!pending) abort();
    pending(record);
    pending = NULL;
    if (memcmp(record, expected, 8) != 0) abort();
    free(record);
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mirror(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Mirror a grid of pixels within each scanline
    for row in data.chunks_exact_mut(4) {
        row.reverse();
    }
}

/// # Safety
/// The caller provides a writable slot for one function pointer
#[unsafe(no_mangle)]
pub unsafe extern "C" fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>) {
    // SAFETY: the destination slot belongs to the waiting dispatcher
    unsafe {
        pending.write(Some(mirror));
    }
}
*/
