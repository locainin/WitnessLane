//! Two writers publish independent completion bits for an opportunistic status snapshot

use std::sync::atomic::{AtomicUsize, Ordering};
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
