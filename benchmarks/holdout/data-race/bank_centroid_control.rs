//! Adjacent blocks contribute to overlapping bins through independent atomic additions

use std::sync::atomic::{AtomicI32, Ordering};
use std::thread;

unsafe extern "C" {
    fn centroid(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { centroid(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [709, 697, 650, 662]);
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

// Locate the amplitude centroid in hundredths of a sample
// Each input is between -9 and 9, so all intermediates fit in int32_t
void centroid(const int32_t *x, int32_t *out) {
    int32_t moment = 0, mass = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t weight = x[i] < 0 ? -x[i] : x[i];
        mass += weight;
        moment += weight * i;
    }
    *out = mass ? moment * 100 / mass : 0;
}
*/
