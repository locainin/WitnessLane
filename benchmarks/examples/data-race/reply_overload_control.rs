//! The requester reuses one result cell after each acknowledged operation

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn overload(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [75, 81, 82, 80, 83, 90, 92, 65],
    [80, 53, 50, 69, 73, 78, 80, 74],
    [81, 82, 83, 84, 85, 86, 87, 88],
    [87, 54, 80, 92, 91, 60, 82, 91],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { overload(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [3, 0, 8, 2]);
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

// Find the longest uninterrupted run above 80 percent utilization
// Each input is a byte, so all intermediates fit in int32_t
void overload(const int32_t *x, int32_t *out) {
    int32_t longest = 0, run = 0;
    for (int i = 0; i < 8; ++i) {
        run = x[i] > 80 ? run + 1 : 0;
        if (run > longest) longest = run;
    }
    *out = longest;
}
*/
