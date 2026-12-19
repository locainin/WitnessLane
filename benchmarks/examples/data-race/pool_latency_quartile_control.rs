//! Two workers pop jobs under a mutex and compute outside the critical section

use std::sync::Mutex;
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
