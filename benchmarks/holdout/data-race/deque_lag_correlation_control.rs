//! Opposite ends of a work deque feed independent statistics combined at shutdown

use std::collections::VecDeque;
use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn lag_correlation(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { lag_correlation(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [-23, 153, -66, 65]);
}

fn consume(queue: &Mutex<VecDeque<usize>>, back: bool) -> [i32; 4] {
    // Identity values also work for a worker that finds the queue empty
    let mut stats = [0, 0, i32::MAX, i32::MIN];
    loop {
        let index = {
            let mut jobs = queue.lock().expect("deque poisoned");
            if back {
                jobs.pop_back()
            } else {
                jobs.pop_front()
            }
        };
        let Some(index) = index else { return stats };
        let mut value = 0;
        measure(&BLOCKS[index], &mut value);
        stats[0] += value;
        stats[1] += value.abs();
        stats[2] = stats[2].min(value);
        stats[3] = stats[3].max(value);
    }
}

fn main() {
    let queue = Mutex::new((0..4).collect());
    let actual = thread::scope(|scope| {
        let worker = scope.spawn(|| consume(&queue, false));
        let b = consume(&queue, true);
        let a = worker.join().expect("consumer failed");
        [a[0] + b[0], a[1] + b[1], a[2].min(b[2]), a[3].max(b[3])]
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Compute unnormalized autocorrelation at a two-sample lag
// Each input is between -9 and 9, so all intermediates fit in int32_t
void lag_correlation(const int32_t *x, int32_t *out) {
    int32_t correlation = 0;
    for (int i = 2; i < 8; ++i) {
        correlation += x[i - 2] * x[i];
    }
    *out = correlation;
}
*/
