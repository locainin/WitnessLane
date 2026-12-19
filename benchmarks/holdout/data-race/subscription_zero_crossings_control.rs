//! An append-only stream lets independent subscribers process every committed block

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn zero_crossings(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { zero_crossings(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [5, 8, 5, 8]);
}

fn main() {
    let stream = Mutex::new(Vec::with_capacity(4));
    let appended = Condvar::new();
    let mut actual = [0; 4];
    let (channels, segments) = actual.split_at_mut(2);
    let subscribe = |out: &mut [i32], channel_order: bool| {
        for i in 0..4 {
            let guard = stream.lock().expect("stream poisoned");
            let entries = appended
                .wait_while(guard, |items| items.len() <= i)
                .expect("stream poisoned");
            // Copy before unlocking so the next append can proceed independently
            let value: i32 = entries[i];
            drop(entries);
            let bin = if channel_order { i % 2 } else { i / 2 };
            out[bin] += value;
        }
    };
    thread::scope(|scope| {
        let channel_reader = scope.spawn(|| subscribe(channels, true));
        let segment_reader = scope.spawn(|| subscribe(segments, false));
        for block in &BLOCKS {
            let mut value = 0;
            measure(block, &mut value);
            stream.lock().expect("stream poisoned").push(value);
            appended.notify_all();
        }
        channel_reader.join().expect("channel reader failed");
        segment_reader.join().expect("segment reader failed");
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Count changes of sign across nonzero samples, ignoring silent gaps
// Each input is between -9 and 9, so all intermediates fit in int32_t
void zero_crossings(const int32_t *x, int32_t *out) {
    int32_t crossings = 0, previous = 0;
    for (int i = 0; i < 8; ++i) {
        if (x[i] == 0) continue;
        if (previous * x[i] < 0) ++crossings;
        previous = x[i];
    }
    *out = crossings;
}
*/
