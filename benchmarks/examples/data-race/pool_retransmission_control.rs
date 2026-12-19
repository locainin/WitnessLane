//! Two workers pop jobs under a mutex and compute outside the critical section

use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn retransmission(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 2, 3, 6, 9, 2, 1, 3],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [7, 7, 8, 9, 1, 2, 3, 6],
    [9, 4, 2, 5, 1, 8, 7, 4],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { retransmission(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [4, 0, 2, 8]);
}

fn drain(queue: &Mutex<Vec<(usize, &mut i32)>>) {
    loop {
        // End the guard before calling foreign code on the uniquely borrowed slot
        let job = queue.lock().expect("queue poisoned").pop();
        let Some((index, out)) = job else { return };
        measure(&BLOCKS[index], out);
    }
}

fn main() {
    let mut actual = [0; 4];
    let queue = Mutex::new(actual.iter_mut().enumerate().collect());
    thread::scope(|scope| {
        let first = scope.spawn(|| drain(&queue));
        let second = scope.spawn(|| drain(&queue));
        first.join().expect("first drain failed");
        second.join().expect("second drain failed");
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Locate the first repeated packet ID using a one-based position or zero if absent
// Each input is a byte, so all intermediates fit in int32_t
void retransmission(const int32_t *x, int32_t *out) {
    *out = 0;
    for (int i = 1; i < 8; ++i) {
        for (int j = 0; j < i; ++j) {
            if (x[i] == x[j]) {
                *out = i + 1;
                return;
            }
        }
    }
}
*/
