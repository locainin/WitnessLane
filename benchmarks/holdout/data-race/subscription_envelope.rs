//! The stream wakes both subscribers when it reserves an entry instead of when it fills it

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn envelope(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

static mut STREAM: [i32; 4] = [0; 4];

fn main() {
    let count = Mutex::new(0);
    let appended = Condvar::new();
    let subscribe = |channel_order: bool| {
        let mut bins = [0_i64; 2];
        for i in 0..4 {
            let guard = count.lock().expect("stream poisoned");
            let reserved = appended
                .wait_while(guard, |n| *n <= i)
                .expect("stream poisoned");
            drop(reserved);
            let bin = if channel_order { i % 2 } else { i / 2 };
            // INTENTIONAL UB: the published count includes an unfinished entry
            bins[bin] += i64::from(unsafe { STREAM[i] });
        }
        bins[0] - bins[1]
    };
    thread::scope(|scope| {
        let channels = scope.spawn(|| subscribe(true));
        let segments = scope.spawn(|| subscribe(false));
        for (i, block) in BLOCKS.iter().enumerate() {
            *count.lock().expect("stream poisoned") += 1;
            appended.notify_all();
            // Both subscribers can already see the reservation
            unsafe { envelope(block.as_ptr(), &raw mut STREAM[i]) };
        }
        std::hint::black_box(channels.join().expect("channel reader failed"));
        std::hint::black_box(segments.join().expect("segment reader failed"));
    });
}

// C code
/*
#include <stdint.h>

// Track a peak with immediate attack and a one-unit decay per sample
// Each input is between -9 and 9, so all intermediates fit in int32_t
void envelope(const int32_t *x, int32_t *out) {
    int32_t level = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t amplitude = x[i] < 0 ? -x[i] : x[i];
        level = amplitude > level - 1 ? amplitude : level - 1;
    }
    *out = level;
}
*/
