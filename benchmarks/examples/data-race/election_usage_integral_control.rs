//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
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
    assert_eq!(actual, [61, 19, 36, 38]);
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
