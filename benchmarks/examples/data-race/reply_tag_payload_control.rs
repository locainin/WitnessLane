//! The requester reuses one result cell after each acknowledged operation

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn tag_payload(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [3, 8, 2, 6, 1, 4, 3, 6],
    [0, 5, 1, 4, 2, 5, 4, 9],
    [3, 4, 3, 1, 3, 2, 3, 3],
    [4, 5, 2, 4, 3, 3, 1, 9],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { tag_payload(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [14, 0, 10, 3]);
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

// Sum payload bytes for tag 3 in a sequence of tag and length pairs
// Each input is a byte, so all intermediates fit in int32_t
void tag_payload(const int32_t *x, int32_t *out) {
    int32_t bytes = 0;
    for (int i = 0; i < 8; i += 2) {
        if (x[i] == 3) bytes += x[i + 1];
    }
    *out = bytes;
}
*/
