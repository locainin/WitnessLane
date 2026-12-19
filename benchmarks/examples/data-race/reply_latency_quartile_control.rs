//! The requester reuses one result cell after each acknowledged operation

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn latency_quartile(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 12, 4, 9, 10, 13, 7, 8],
    [3, 2, 3, 4, 3, 3, 8, 3],
    [1, 19, 4, 16, 20, 18, 9, 13],
    [7, 6, 5, 4, 3, 2, 1, 0],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { latency_quartile(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [10, 3, 18, 5]);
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

// Select the sixth smallest of eight latencies for the nearest-rank upper quartile
// Each input is a byte, so all intermediates fit in int32_t
void latency_quartile(const int32_t *x, int32_t *out) {
    int32_t ranked[8];
    // Insert each latency into the sorted prefix
    for (int i = 0; i < 8; ++i) {
        int j = i;
        while (j > 0 && ranked[j - 1] > x[i]) {
            ranked[j] = ranked[j - 1];
            --j;
        }
        ranked[j] = x[i];
    }
    *out = ranked[5];
}
*/
