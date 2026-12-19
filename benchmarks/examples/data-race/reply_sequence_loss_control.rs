//! The requester reuses one result cell after each acknowledged operation

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn sequence_loss(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [1, 2, 5, 6, 8, 9, 11, 13],
    [13, 14, 15, 16, 17, 18, 19, 20],
    [0, 4, 8, 12, 16, 20, 24, 28],
    [1, 3, 4, 5, 6, 7, 8, 9],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { sequence_loss(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [5, 0, 21, 1]);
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

// Measure missing sequence numbers between strictly increasing packet IDs
// Each input is a byte, so all intermediates fit in int32_t
void sequence_loss(const int32_t *x, int32_t *out) {
    int32_t missing = 0;
    for (int i = 1; i < 8; ++i) {
        missing += x[i] - x[i - 1] - 1;
    }
    *out = missing;
}
*/
