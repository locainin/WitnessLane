//! Two writers publish independent completion bits for an opportunistic status snapshot

use std::sync::atomic::{AtomicUsize, Ordering};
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

static READY: AtomicUsize = AtomicUsize::new(0);
static mut SLOTS: [i32; 4] = [0; 4];

fn publish(start: usize) {
    for index in (start..4).step_by(2) {
        // SAFETY: the two writers have disjoint parity and each slot is written once
        let slot = unsafe { &mut *(&raw mut SLOTS).cast::<i32>().add(index) };
        measure(&BLOCKS[index], slot);
        READY.fetch_or(1 << index, Ordering::AcqRel);
    }
}

fn main() {
    let worker = thread::spawn(|| publish(1));
    publish(0);
    let mut actual = [0; 4];
    let mask = READY.load(Ordering::Acquire);
    for (index, out) in actual.iter_mut().enumerate() {
        if mask & (1 << index) != 0 {
            // SAFETY: the acquire observes the chain of publications for every set bit
            *out = unsafe { SLOTS[index] };
        }
    }
    worker.join().expect("publisher failed");
    for (index, out) in actual.iter_mut().enumerate() {
        if mask & (1 << index) == 0 {
            // SAFETY: the join covers the remaining slots
            *out = unsafe { SLOTS[index] };
        }
    }
    verify(actual);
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
