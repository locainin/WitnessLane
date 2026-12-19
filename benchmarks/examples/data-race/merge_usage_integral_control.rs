//! Two shards rank local results before the parent merges their ordered runs

use std::thread;

unsafe extern "C" {
    fn usage_integral(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [1, 4, 2, 3, 9, 5, 1, 6],
    [4, 2, 0, 3, 1, 3, 8, 1],
    [2, 6, 1, 6, 0, 0, 3, 6],
    [6, 0, 9, 1, 2, 2, 5, 5],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { usage_integral(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [19, 36, 38, 61]);
}

fn rank_pair(side: usize) -> [i32; 2] {
    let mut pair = [0; 2];
    for (i, out) in pair.iter_mut().enumerate() {
        measure(&BLOCKS[2 * side + i], out);
    }
    pair.sort_unstable();
    pair
}

fn main() {
    let worker = thread::spawn(|| rank_pair(0));
    let right = rank_pair(1);
    let left = worker.join().expect("ranking failed");
    // The parent owns both sorted runs after taking the worker's return value
    let (mut a, mut b) = (0, 0);
    let mut actual = [0; 4];
    for out in &mut actual {
        if b == 2 || (a < 2 && left[a] <= right[b]) {
            *out = left[a];
            a += 1;
        } else {
            *out = right[b];
            b += 1;
        }
    }
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Integrate four rate samples weighted by their respective durations
// Each input is a byte, so all intermediates fit in int32_t
void usage_integral(const int32_t *x, int32_t *out) {
    int32_t total = 0;
    for (int i = 0; i < 8; i += 2) {
        total += x[i] * x[i + 1];
    }
    *out = total;
}
*/
