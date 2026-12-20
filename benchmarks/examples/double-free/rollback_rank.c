// Commit releases the ranked record without removing it from the rollback stack

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rank(uint8_t *base);

int main(void) {
    const uint8_t input[] = {80, 13, 32, 13, 77, 21};
    const uint8_t expected[] = {13, 13, 21, 32, 77, 80};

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
        if (count == 3) {
            uint8_t *record = stages[count - 1];
            rank(record);
            if (memcmp(record, expected, 6) != 0) abort();
            free(record);
        }
        // INTENTIONAL UB: rollback visits the committed record a second time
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
pub unsafe extern "C" fn rank(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Order finish times from fastest to slowest, retaining ties
    data.sort_unstable();
}
*/
