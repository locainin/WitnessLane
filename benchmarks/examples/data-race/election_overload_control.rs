//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn overload(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [75, 81, 82, 80, 83, 90, 92, 65],
    [80, 53, 50, 69, 73, 78, 80, 74],
    [81, 82, 83, 84, 85, 86, 87, 88],
    [87, 54, 80, 92, 91, 60, 82, 91],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { overload(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [3, 0, 8, 2]);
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

// Find the longest uninterrupted run above 80 percent utilization
// Each input is a byte, so all intermediates fit in int32_t
void overload(const int32_t *x, int32_t *out) {
    int32_t longest = 0, run = 0;
    for (int i = 0; i < 8; ++i) {
        run = x[i] > 80 ? run + 1 : 0;
        if (run > longest) longest = run;
    }
    *out = longest;
}
*/
