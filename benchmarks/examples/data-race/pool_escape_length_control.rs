//! Two workers pop jobs under a mutex and compute outside the critical section

use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn escape_length(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [125, 126, 1, 2, 0, 9, 4, 250],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [126, 126, 125, 125, 126, 125, 125, 126],
    [1, 0, 126, 0, 4, 7, 6, 1],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { escape_length(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [10, 8, 16, 9]);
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

// Count bytes after escaping every frame delimiter and escape byte
// Each input is a byte, so all intermediates fit in int32_t
void escape_length(const int32_t *x, int32_t *out) {
    int32_t length = 0;
    for (int i = 0; i < 8; ++i) {
        length += (x[i] == 125 || x[i] == 126) ? 2 : 1;
    }
    *out = length;
}
*/
