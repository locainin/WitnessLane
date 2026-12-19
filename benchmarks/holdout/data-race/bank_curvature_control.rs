//! Adjacent blocks contribute to overlapping bins through independent atomic additions

use std::sync::atomic::{AtomicI32, Ordering};
use std::thread;

unsafe extern "C" {
    fn curvature(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { curvature(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [45, 25, 15, 35]);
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

// Find the strongest absolute response of the three-tap second difference filter
// Each input is between -9 and 9, so all intermediates fit in int32_t
void curvature(const int32_t *x, int32_t *out) {
    int32_t peak = 0;
    for (int i = 1; i < 7; ++i) {
        int32_t edge = x[i - 1] - 2 * x[i] + x[i + 1];
        int32_t strength = edge < 0 ? -edge : edge;
        if (strength > peak) peak = strength;
    }
    *out = peak;
}
*/
