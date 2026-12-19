//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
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
    assert_eq!(actual, [14, 0, 10, 3]);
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
