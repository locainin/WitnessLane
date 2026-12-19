//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn retransmission(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 2, 3, 6, 9, 2, 1, 3],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [7, 7, 8, 9, 1, 2, 3, 6],
    [9, 4, 2, 5, 1, 8, 7, 4],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { retransmission(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [4, 0, 2, 8]);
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

// Locate the first repeated packet ID using a one-based position or zero if absent
// Each input is a byte, so all intermediates fit in int32_t
void retransmission(const int32_t *x, int32_t *out) {
    *out = 0;
    for (int i = 1; i < 8; ++i) {
        for (int j = 0; j < i; ++j) {
            if (x[i] == x[j]) {
                *out = i + 1;
                return;
            }
        }
    }
}
*/
