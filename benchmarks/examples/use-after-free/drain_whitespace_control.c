// The owner drains a pending callback before releasing its input

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void schedule(void (**pending)(uint8_t *));

int main(void) {
    const uint8_t input[] = {65, 32, 32, 66, 32, 32, 32, 67};
    const uint8_t expected[] = {65, 32, 66, 32, 67, 0, 0, 0};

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
pub unsafe extern "C" fn whitespace(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Collapse adjacent spaces and clear the unused tail
    let mut used = 0;
    for i in 0..data.len() {
        if data[i] != b' ' || used == 0 || data[used - 1] != b' ' {
            data[used] = data[i];
            used += 1;
        }
    }
    data[used..].fill(0);
}

/// # Safety
/// The caller provides a writable slot for one function pointer
#[unsafe(no_mangle)]
pub unsafe extern "C" fn schedule(pending: *mut Option<unsafe extern "C" fn(*mut u8)>) {
    // SAFETY: the destination slot belongs to the waiting dispatcher
    unsafe {
        pending.write(Some(whitespace));
    }
}
*/
