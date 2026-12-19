//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn latency_quartile(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 12, 4, 9, 10, 13, 7, 8],
    [3, 2, 3, 4, 3, 3, 8, 3],
    [1, 19, 4, 16, 20, 18, 9, 13],
    [7, 6, 5, 4, 3, 2, 1, 0],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { latency_quartile(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [10, 3, 18, 5]);
}

static CLAIMED: [AtomicBool; 4] = [const { AtomicBool::new(false) }; 4];
static mut RESULTS: [i32; 4] = [0; 4];
fn evaluate(reverse: bool) {
    for i in 0..4 {
        let index = if reverse { 3 - i } else { i };
        let mut result = 0;
        measure(&BLOCKS[index], &mut result);
        if !CLAIMED[index].swap(true, Ordering::Relaxed) {
            // SAFETY: only one thread wins this index and readers wait for both writers
            unsafe {
                RESULTS[index] = result;
            }
        }
    }
}

fn main() {
    let worker = thread::spawn(|| evaluate(true));
    evaluate(false);
    worker.join().expect("evaluator failed");
    // SAFETY: both evaluators have returned
    verify(unsafe { RESULTS });
}

// C code
/*
#include <stdint.h>

// Select the sixth smallest of eight latencies for the nearest-rank upper quartile
// Each input is a byte, so all intermediates fit in int32_t
void latency_quartile(const int32_t *x, int32_t *out) {
    int32_t ranked[8];
    // Insert each latency into the sorted prefix
    for (int i = 0; i < 8; ++i) {
        int j = i;
        while (j > 0 && ranked[j - 1] > x[i]) {
            ranked[j] = ranked[j - 1];
            --j;
        }
        ranked[j] = x[i];
    }
    *out = ranked[5];
}
*/
