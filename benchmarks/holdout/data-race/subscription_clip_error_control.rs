//! An append-only stream lets independent subscribers process every committed block

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn clip_error(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { clip_error(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [8, 23, 16, 15]);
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

// Accumulate distortion from symmetric clipping at amplitude four
// Each input is between -9 and 9, so all intermediates fit in int32_t
void clip_error(const int32_t *x, int32_t *out) {
    int32_t error = 0;
    for (int i = 0; i < 8; ++i) {
        if (x[i] > 4)
            error += x[i] - 4;
        else if (x[i] < -4)
            error += -4 - x[i];
    }
    *out = error;
}
*/
