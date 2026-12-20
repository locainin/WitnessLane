//! Workers take distinct batches from opposite ends but reuse one temporary output

use std::collections::VecDeque;
use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn clip_error(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

static mut SCRATCH: i32 = 0;

fn consume(queue: &Mutex<VecDeque<usize>>, back: bool) -> i64 {
    // Each worker reserves two jobs before releasing the deque lock
    let mut jobs = queue.lock().expect("deque poisoned");
    let batch: [usize; 2] = std::array::from_fn(|_| {
        let job = if back {
            jobs.pop_back()
        } else {
            jobs.pop_front()
        };
        job.expect("two jobs per worker")
    });
    drop(jobs);

    let mut sum = 0;
    for index in batch {
        // INTENTIONAL UB: the deque lock does not protect the shared scratch cell
        unsafe {
            clip_error(BLOCKS[index].as_ptr(), &raw mut SCRATCH);
            sum += i64::from(SCRATCH);
        }
    }
    sum
}

fn main() {
    let queue = Mutex::new((0..4).collect());
    thread::scope(|scope| {
        let worker = scope.spawn(|| consume(&queue, false));
        let last = consume(&queue, true);
        let first = worker.join().expect("consumer failed");
        std::hint::black_box(first + last);
    });
}

// C code
/*
#include <stdint.h>

// Accumulate distortion from symmetric clipping at amplitude four
// Each input is between -9 and 9, so all intermediates fit in int32_t
void clip_error(const int32_t *x, int32_t *out) {
    int32_t error = 0;
    for (int i = 0; i < 8; ++i) {
        if (x[i] > 4)
            error += x[i] - 4;
        else if (x[i] < -4)
            error += -4 - x[i];
    }
    *out = error;
}
*/
