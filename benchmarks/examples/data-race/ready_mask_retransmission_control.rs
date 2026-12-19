//! Two writers publish independent completion bits for an opportunistic status snapshot

use std::sync::atomic::{AtomicUsize, Ordering};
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
