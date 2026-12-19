// The first sweep preserves marked work until the editor clears its live mark

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void transpose(uint8_t *base);
extern void sweep(uint8_t **pool, const uint8_t *live);

int main(void) {
    const uint8_t input[] = {1, 2, 3, 4, 5, 6, 7, 8, 9};
    const uint8_t expected[] = {1, 4, 7, 2, 5, 8, 3, 6, 9};

    uint8_t *pool[3];
    uint8_t live[] = {0, 1, 0};
    for (size_t i = 0; i < 3; ++i) {
        pool[i] = malloc(9);
        if (!pool[i]) abort();
    }
    memcpy(pool[1], input, 9);
    sweep(pool, live);
    if (pool[0] || !pool[1] || pool[2]) abort();
    transpose(pool[1]);
    if (memcmp(pool[1], expected, 9) != 0) abort();
    live[1] = 0;
    sweep(pool, live);
    if (pool[1]) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn free(base: *mut c_void);
}

/// # Safety
/// The caller grants exclusive access to 9 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpose(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 9]>() };
    // Transpose the square tile across its main diagonal
    for i in 0..3 {
        for j in 0..i {
            data.swap(3 * i + j, 3 * j + i);
        }
    }
}

/// # Safety
/// The three writable slots hold distinct malloc owners or null and have separate live flags
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sweep(pool: *mut *mut u8, live: *const u8) {
    // SAFETY: both arrays cover three entries and each released slot is cleared
    unsafe {
        for i in 0..3 {
            let slot = pool.add(i);
            if live.add(i).read() == 0 && !slot.read().is_null() {
                free(slot.replace(std::ptr::null_mut()).cast());
            }
        }
    }
}
*/
