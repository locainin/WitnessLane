//! Two writers publish independent completion bits for an opportunistic status snapshot

use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

unsafe extern "C" {
    fn jitter(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [0, 4, 7, 13, 14, 18, 21, 25],
    [3, 6, 9, 12, 15, 18, 21, 24],
    [1, 2, 4, 7, 11, 16, 22, 29],
    [0, 1, 8, 9, 16, 17, 24, 25],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { jitter(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [14, 0, 6, 36]);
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

// Accumulate the absolute change between consecutive interarrival times
// Each input is a byte, so all intermediates fit in int32_t
void jitter(const int32_t *x, int32_t *out) {
    int32_t jitter = 0;
    int32_t last = x[1] - x[0];
    for (int i = 2; i < 8; ++i) {
        int32_t interval = x[i] - x[i - 1];
        jitter += interval > last ? interval - last : last - interval;
        last = interval;
    }
    *out = jitter;
}
*/
