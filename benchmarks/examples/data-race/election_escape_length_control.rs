//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn escape_length(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [125, 126, 1, 2, 0, 9, 4, 250],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [126, 126, 125, 125, 126, 125, 125, 126],
    [1, 0, 126, 0, 4, 7, 6, 1],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { escape_length(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [10, 8, 16, 9]);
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

// Count bytes after escaping every frame delimiter and escape byte
// Each input is a byte, so all intermediates fit in int32_t
void escape_length(const int32_t *x, int32_t *out) {
    int32_t length = 0;
    for (int i = 0; i < 8; ++i) {
        length += (x[i] == 125 || x[i] == 126) ? 2 : 1;
    }
    *out = length;
}
*/
