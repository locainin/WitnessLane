//! Two shards rank local results before the parent merges their ordered runs

use std::thread;

unsafe extern "C" {
    fn sequence_loss(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [1, 2, 5, 6, 8, 9, 11, 13],
    [13, 14, 15, 16, 17, 18, 19, 20],
    [0, 4, 8, 12, 16, 20, 24, 28],
    [1, 3, 4, 5, 6, 7, 8, 9],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { sequence_loss(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [0, 1, 5, 21]);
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

// Measure missing sequence numbers between strictly increasing packet IDs
// Each input is a byte, so all intermediates fit in int32_t
void sequence_loss(const int32_t *x, int32_t *out) {
    int32_t missing = 0;
    for (int i = 1; i < 8; ++i) {
        missing += x[i] - x[i - 1] - 1;
    }
    *out = missing;
}
*/
