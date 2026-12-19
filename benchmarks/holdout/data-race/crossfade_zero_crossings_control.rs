//! Workers publish block measurements at a barrier before blending across the seam

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    fn zero_crossings(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { zero_crossings(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [2, 2, 3, 5]);
}

static mut SAMPLES: [i32; 4] = [0; 4];

fn blend(start: usize, phase: &Barrier, out: &mut [i32]) {
    for i in start..start + 2 {
        // SAFETY: each worker writes only its own half and releases the borrow before waiting
        let slot = unsafe { &mut *(&raw mut SAMPLES).cast::<i32>().add(i) };
        measure(&BLOCKS[i], slot);
    }
    phase.wait();
    // SAFETY: the barrier publishes both halves and there are no further writes
    let samples = unsafe { SAMPLES };
    for (i, value) in (start..start + 2).zip(out) {
        *value = (3 * samples[i] + samples[(i + 1) % 4]) / 4;
    }
}

fn main() {
    let phase = Barrier::new(2);
    let mut actual = [0; 4];
    let (left, right) = actual.split_at_mut(2);
    thread::scope(|scope| {
        let worker = scope.spawn(|| blend(0, &phase, left));
        blend(2, &phase, right);
        worker.join().expect("blend failed");
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Count changes of sign across nonzero samples, ignoring silent gaps
// Each input is between -9 and 9, so all intermediates fit in int32_t
void zero_crossings(const int32_t *x, int32_t *out) {
    int32_t crossings = 0, previous = 0;
    for (int i = 0; i < 8; ++i) {
        if (x[i] == 0) continue;
        if (previous * x[i] < 0) ++crossings;
        previous = x[i];
    }
    *out = crossings;
}
*/
