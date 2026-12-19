// Rollback releases only completed stages and the committed record has a separate owner

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void units(uint8_t *base);

int main(void) {
    const uint8_t input[] = {65, 0, 125, 0, 59, 0};
    const uint8_t expected[] = {1, 5, 2, 5, 0, 59};

    for (size_t completed = 1; completed <= 3; ++completed) {
        uint8_t *stages[3];
        size_t count = 0;
        while (count < completed) {
            uint8_t *stage = malloc(6);
            if (!stage) abort();
            if (count == 0) {
                memcpy(stage, input, 6);
            } else {
                memcpy(stage, stages[count - 1], 6);
            }
            stages[count++] = stage;
        }
        // Commit pops the final record before the rollback loop
        if (count == 3) {
            uint8_t *record = stages[--count];
            units(record);
            if (memcmp(record, expected, 6) != 0) abort();
            free(record);
        }
        while (count)
            free(stages[--count]);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 6 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn units(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Split a duration in seconds into minutes and seconds per record
    for record in data.chunks_exact_mut(2) {
        record[1] = record[0] % 60;
        record[0] /= 60;
    }
}
*/
