//! Concurrent paths across a two by two tile meet at the maximum-weight terminal cell

use std::thread;

unsafe extern "C" {
    fn lag_correlation(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { lag_correlation(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [-66, -82, -72, -7]);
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

// Compute unnormalized autocorrelation at a two-sample lag
// Each input is between -9 and 9, so all intermediates fit in int32_t
void lag_correlation(const int32_t *x, int32_t *out) {
    int32_t correlation = 0;
    for (int i = 2; i < 8; ++i) {
        correlation += x[i - 2] * x[i];
    }
    *out = correlation;
}
*/
