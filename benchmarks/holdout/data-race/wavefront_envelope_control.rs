//! Concurrent paths across a two by two tile meet at the maximum-weight terminal cell

use std::thread;

unsafe extern "C" {
    fn envelope(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { envelope(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [7, 12, 8, 20]);
}

fn extend(origin: &i32, index: usize, out: &mut i32) {
    measure(&BLOCKS[index], out);
    *out += origin;
}

fn main() {
    let mut actual = [0; 4];
    let [origin, east, south, end] = &mut actual;
    measure(&BLOCKS[0], origin);
    // Both paths borrow the origin immutably and update disjoint intermediate cells
    thread::scope(|scope| {
        let path = scope.spawn(|| extend(origin, 1, east));
        extend(origin, 2, south);
        path.join().expect("path failed");
    });
    measure(&BLOCKS[3], end);
    *end += (*east).max(*south);
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Track a peak with immediate attack and a one-unit decay per sample
// Each input is between -9 and 9, so all intermediates fit in int32_t
void envelope(const int32_t *x, int32_t *out) {
    int32_t level = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t amplitude = x[i] < 0 ? -x[i] : x[i];
        level = amplitude > level - 1 ? amplitude : level - 1;
    }
    *out = level;
}
*/
