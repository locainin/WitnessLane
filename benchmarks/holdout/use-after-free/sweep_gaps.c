// A saved interpolation result outlives its mark in the allocation pool

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void gaps(uint8_t *base);
extern void sweep(uint8_t **pool, const uint8_t *live);

int main(void) {
    const uint8_t input[] = {15, 0, 23, 17, 0, 9, 0, 41};
    const uint8_t expected[] = {15, 19, 23, 17, 13, 9, 25, 41};

    uint8_t *pool[3];
    uint8_t live[] = {0, 1, 0};
    for (size_t i = 0; i < 3; ++i) {
        pool[i] = malloc(8);
        if (!pool[i]) abort();
    }
    memcpy(pool[1], input, 8);
    sweep(pool, live);
    if (pool[0] || !pool[1] || pool[2]) abort();
    gaps(pool[1]);
    if (memcmp(pool[1], expected, 8) != 0) abort();
    uint8_t *interpolated = &pool[1][1];
    live[1] = 0;
    sweep(pool, live);
    if (pool[1]) abort();
    // INTENTIONAL UB: clearing the mark allowed the second sweep to release the record
    volatile uint8_t reading = *interpolated;
    (void)reading;
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::ffi::c_void;

unsafe extern "C" {
    fn free(base: *mut c_void);
}

/// # Safety
/// The caller grants exclusive access to 8 initialized bytes for this call
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gaps(base: *mut u8) {
    // SAFETY: the caller keeps the entire record live until the update completes
    let data = unsafe { &mut *base.cast::<[u8; 8]>() };
    // Interpolate isolated missing readings between known neighbors
    for i in 1..data.len() - 1 {
        if data[i] == 0 {
            data[i] = data[i - 1].midpoint(data[i + 1]);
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
