// The dispatcher releases the queued input before the callback counts spaces

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef size_t (*counter)(const uint8_t *);
extern void schedule(counter *pending);

int main(void) {
    const uint8_t input[] = {65, 32, 32, 66, 32, 32, 32, 67};
    uint8_t *record = malloc(sizeof input);
    if (!record) abort();
    memcpy(record, input, sizeof input);
    counter pending = NULL;
    schedule(&pending);
    if (!pending) abort();
    free(record);
    // INTENTIONAL UB: the queued callback reads the retired input
    volatile size_t spaces = pending(record);
    (void)spaces;
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" fn count_spaces(record: *const u8) -> usize {
    // The caller must retain the record until this scan returns
    (0..8).filter(|&i| unsafe { record.add(i).read() } == b' ').count()
}

/// # Safety
/// The dispatcher provides a writable callback slot
#[unsafe(no_mangle)]
pub unsafe extern "C" fn schedule(pending: *mut Option<unsafe extern "C" fn(*const u8) -> usize>) {
    // SAFETY: the slot itself is live even if the queued input expires
    unsafe { pending.write(Some(count_spaces)) };
}
*/
