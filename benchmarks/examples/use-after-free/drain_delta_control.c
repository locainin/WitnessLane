// The owner drains a pending callback before releasing its input

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void schedule(void (**pending)(uint8_t *));

int main(void) {
    const uint8_t input[] = {4, 6, 6, 10, 19, 22};
    const uint8_t expected[] = {4, 2, 0, 4, 9, 3};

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
pub unsafe extern "C" fn delta(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Convert cumulative meter readings to increments, keeping the initial reading
    for i in (1..data.len()).rev() {
        data[i] -= data[i - 1];
    }
}

/// # Safety
/// The caller provides a writable slot for one function pointer
#[unsafe(no_mangle)]
pub unsafe extern "C" fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>) {
    // SAFETY: the destination slot belongs to the waiting dispatcher
    unsafe {
        pending.write(Some(delta));
    }
}
*/
