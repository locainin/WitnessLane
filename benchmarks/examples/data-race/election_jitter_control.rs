//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn jitter(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [0, 4, 7, 13, 14, 18, 21, 25],
    [3, 6, 9, 12, 15, 18, 21, 24],
    [1, 2, 4, 7, 11, 16, 22, 29],
    [0, 1, 8, 9, 16, 17, 24, 25],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { jitter(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [14, 0, 6, 36]);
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

// Accumulate the absolute change between consecutive interarrival times
// Each input is a byte, so all intermediates fit in int32_t
void jitter(const int32_t *x, int32_t *out) {
    int32_t jitter = 0;
    int32_t last = x[1] - x[0];
    for (int i = 2; i < 8; ++i) {
        int32_t interval = x[i] - x[i - 1];
        jitter += interval > last ? interval - last : last - interval;
        last = interval;
    }
    *out = jitter;
}
*/
