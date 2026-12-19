// Duplicate entries in a cleanup list lose their claims while all pointers are still live

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void balance(uint8_t *base);

int main(void) {
    const uint8_t input[] = {7, 11, 5, 0, 4};
    const uint8_t expected[] = {7, 18, 23, 23, 27};

    uint8_t *first = malloc(5);
    if (!first) abort();
    uint8_t *second = malloc(5);
    if (!second) abort();
    memcpy(first, input, 5);
    memcpy(second, input, 5);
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
        balance(jobs[i]);
        if (memcmp(jobs[i], expected, 5) != 0) abort();
        free(jobs[i]);
    }
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller grants exclusive access to 5 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn balance(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 5]>() };
    // Apply deposits in order to obtain running account balances
    for i in 1..data.len() {
        data[i] += data[i - 1];
    }
}
*/
