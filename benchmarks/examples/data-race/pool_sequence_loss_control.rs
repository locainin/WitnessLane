//! Two workers pop jobs under a mutex and compute outside the critical section

use std::sync::Mutex;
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
