//! Adjacent blocks contribute to overlapping bins through independent atomic additions

use std::sync::atomic::{AtomicI32, Ordering};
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
    assert_eq!(actual, [9, 5, 4, 8]);
}

fn scatter(start: usize, bins: &[AtomicI32; 4]) {
    for index in (start..4).step_by(2) {
        let mut value = 0;
        measure(&BLOCKS[index], &mut value);
        // Atomics preserve concurrent additions and the join precedes all final reads
        bins[index].fetch_add(value, Ordering::Relaxed);
        bins[(index + 1) % 4].fetch_add(value, Ordering::Relaxed);
    }
}

fn main() {
    let bins = [const { AtomicI32::new(0) }; 4];
    thread::scope(|scope| {
        let worker = scope.spawn(|| scatter(0, &bins));
        scatter(1, &bins);
        worker.join().expect("scatter failed");
    });
    verify(bins.map(AtomicI32::into_inner));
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
