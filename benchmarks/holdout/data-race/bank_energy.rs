//! The two workers partition inputs by parity but update overlapping output bins

use std::thread;

unsafe extern "C" {
    fn energy(input: *const i32, bin: *mut u32) -> u32;
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

static mut BINS: [u32; 4] = [0; 4];

fn scatter(start: usize) {
    for i in (start..4).step_by(2) {
        // C updates the primary bin and returns its contribution to the next bin
        let value = unsafe { energy(BLOCKS[i].as_ptr(), &raw mut BINS[i]) };
        let next = (i + 1) % 4;
        // INTENTIONAL UB: the adjacent bin also receives a non-atomic update from C
        unsafe { BINS[next] = BINS[next].wrapping_add(value) };
    }
}

fn main() {
    let worker = thread::spawn(|| scatter(0));
    scatter(1);
    worker.join().expect("scatter failed");
}

// C code
/*
#include <stdint.h>

// Measure signal energy as the sum of squared amplitudes
// Each input is between -9 and 9, so all intermediates fit in int32_t
uint32_t energy(const int32_t *x, uint32_t *bin) {
    int32_t energy = 0;
    for (int i = 0; i < 8; ++i) energy += x[i] * x[i];
    *bin += (uint32_t)energy;
    return (uint32_t)energy;
}
*/
