//! The requester reuses one result cell after each acknowledged operation

use std::sync::{Condvar, Mutex};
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

fn main() {
    let cell = Mutex::new((None::<usize>, 0));
    let changed = Condvar::new();
    let mut actual = [0; 4];
    thread::scope(|scope| {
        let server = scope.spawn(|| {
            let mut state = cell.lock().expect("cell poisoned");
            for _ in 0..4 {
                state = changed
                    .wait_while(state, |s| s.0.is_none())
                    .expect("cell poisoned");
                let index = state.0.take().expect("request pending");
                // The lock hides the cleared request until the answer is complete
                measure(&BLOCKS[index], &mut state.1);
                changed.notify_one();
            }
        });
        let mut cell = cell.lock().expect("cell poisoned");
        for index in (0..4).rev() {
            cell.0 = Some(index);
            changed.notify_one();
            cell = changed
                .wait_while(cell, |s| s.0.is_some())
                .expect("cell poisoned");
            actual[index] = cell.1;
        }
        drop(cell);
        server.join().expect("server failed");
    });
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
