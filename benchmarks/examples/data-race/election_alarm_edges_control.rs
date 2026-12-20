//! Redundant evaluators approach opposite ends and commit only the first result per block

use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

unsafe extern "C" {
    fn alarm_edges(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [3, 4, 5, 6, 8, 12, 1, 0],
    [0, 5, 0, 5, 0, 5, 0, 5],
    [1, 2, 3, 8, 9, 0, 8, 3],
    [7, 7, 7, 7, 7, 7, 7, 7],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { alarm_edges(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [2, 4, 0, 1]);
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

// Count rising edges of alarm bit 2 with the line initially low
// Each input is a byte, so all intermediates fit in int32_t
void alarm_edges(const int32_t *x, int32_t *out) {
    int32_t alarms = 0;
    int32_t previous = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t active = x[i] & 4;
        if (active && !previous) ++alarms;
        previous = active;
    }
    *out = alarms;
}
*/
