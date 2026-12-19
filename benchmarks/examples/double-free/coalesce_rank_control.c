// Duplicate entries in a cleanup list lose their claims while all pointers are still live

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void rank(uint8_t *base);

int main(void) {
    const uint8_t input[] = {80, 13, 32, 13, 77, 21};
    const uint8_t expected[] = {13, 13, 21, 32, 77, 80};

    uint8_t *first = malloc(6);
    if (!first) abort();
    uint8_t *second = malloc(6);
    if (!second) abort();
    memcpy(first, input, 6);
    memcpy(second, input, 6);
    uint8_t *jobs[] = {first, second, first, second};
    for (size_t i = 0; i < 4; ++i) {
        for (size_t j = 0; j < i; ++j) {
            if (jobs[i] == jobs[j]) {
                jobs[i] = NULL;
                break;
            }
        }
    }
    if (jobs[2] || jobs[3]) abort();
    for (size_t i = 0; i < 4; ++i) {
        if (!jobs[i]) continue;
        rank(jobs[i]);
        if (memcmp(jobs[i], expected, 6) != 0) abort();
        free(jobs[i]);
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
