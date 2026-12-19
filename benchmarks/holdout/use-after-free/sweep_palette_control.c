// The first sweep preserves marked work until the editor clears its live mark

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void palette(uint8_t *base);
extern void sweep(uint8_t **pool, const uint8_t *live);

int main(void) {
    const uint8_t input[] = {3, 1, 0, 1, 2, 0, 2};
    const uint8_t expected[] = {250, 60, 20, 60, 140, 20, 140};

    uint8_t *pool[3];
    uint8_t live[] = {0, 1, 0};
    for (size_t i = 0; i < 3; ++i) {
        pool[i] = malloc(7);
        if (!pool[i]) abort();
    }
    memcpy(pool[1], input, 7);
    sweep(pool, live);
    if (pool[0] || !pool[1] || pool[2]) abort();
    palette(pool[1]);
    if (memcmp(pool[1], expected, 7) != 0) abort();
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
/// The caller grants exclusive access to 7 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn palette(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 7]>() };
    // Resolve indexed colors through a brightness palette
    let colors = [20, 60, 140, 250];
    for index in data {
        *index = colors[usize::from(*index)];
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
