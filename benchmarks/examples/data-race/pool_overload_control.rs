//! Two workers pop jobs under a mutex and compute outside the critical section

use std::sync::Mutex;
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
