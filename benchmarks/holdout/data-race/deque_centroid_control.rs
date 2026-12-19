//! Opposite ends of a work deque feed independent statistics combined at shutdown

use std::collections::VecDeque;
use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn centroid(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { centroid(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [1359, 1359, 300, 397]);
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

// Locate the amplitude centroid in hundredths of a sample
// Each input is between -9 and 9, so all intermediates fit in int32_t
void centroid(const int32_t *x, int32_t *out) {
    int32_t moment = 0, mass = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t weight = x[i] < 0 ? -x[i] : x[i];
        mass += weight;
        moment += weight * i;
    }
    *out = mass ? moment * 100 / mass : 0;
}
*/
