// Duplicate entries in a cleanup list lose their claims while all pointers are still live

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void trim(uint8_t *base);

int main(void) {
    const uint8_t input[] = {30, 0, 16, 13, 19, 80};
    const uint8_t expected[] = {14, 0, 0, 0, 3, 64};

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
        trim(jobs[i]);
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
pub unsafe extern "C" fn trim(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 6]>() };
    // Subtract the black level from each intensity without underflow
    for pixel in data {
        *pixel = pixel.saturating_sub(16);
    }
}
*/
