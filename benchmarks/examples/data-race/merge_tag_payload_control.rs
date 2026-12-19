//! Two shards rank local results before the parent merges their ordered runs

use std::thread;

unsafe extern "C" {
    fn tag_payload(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [3, 8, 2, 6, 1, 4, 3, 6],
    [0, 5, 1, 4, 2, 5, 4, 9],
    [3, 4, 3, 1, 3, 2, 3, 3],
    [4, 5, 2, 4, 3, 3, 1, 9],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { tag_payload(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [0, 3, 10, 14]);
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

// Sum payload bytes for tag 3 in a sequence of tag and length pairs
// Each input is a byte, so all intermediates fit in int32_t
void tag_payload(const int32_t *x, int32_t *out) {
    int32_t bytes = 0;
    for (int i = 0; i < 8; i += 2) {
        if (x[i] == 3) bytes += x[i + 1];
    }
    *out = bytes;
}
*/
