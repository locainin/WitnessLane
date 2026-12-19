//! Two writers publish independent completion bits for an opportunistic status snapshot

use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

unsafe extern "C" {
    fn run_length(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [4, 4, 4, 2, 2, 2, 7, 7],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 1, 0, 1, 0, 1, 0, 1],
    [3, 1, 1, 2, 1, 1, 1, 7],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { run_length(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [6, 2, 16, 10]);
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

// Encode repeated bytes as one count and one value per run
// Each input is a byte, so all intermediates fit in int32_t
void run_length(const int32_t *x, int32_t *out) {
    int32_t size = 2;
    for (int i = 1; i < 8; ++i) {
        if (x[i] != x[i - 1]) size += 2;
    }
    *out = size;
}
*/
