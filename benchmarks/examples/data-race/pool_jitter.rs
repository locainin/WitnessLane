//! The coordinator mistakes an empty queue for completion of the last job

use std::sync::{Condvar, Mutex};
use std::thread;

unsafe extern "C" {
    fn jitter(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [0, 4, 7, 13, 14, 18, 21, 25],
    [3, 6, 9, 12, 15, 18, 21, 24],
    [1, 2, 4, 7, 11, 16, 22, 29],
    [0, 1, 8, 9, 16, 17, 24, 25],
];

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [14, 0, 6, 36]);
}

static mut RESULTS: [i32; 4] = [0; 4];

fn drain(queue: &Mutex<usize>, empty: &Condvar) {
    loop {
        let mut pending = queue.lock().expect("queue poisoned");
        if *pending == 0 {
            return;
        }
        *pending -= 1;
        let index = *pending;
        if index == 0 {
            empty.notify_one();
        }
        drop(pending);
        // Popping gives the worker a unique slot but the coordinator reads it early
        unsafe { jitter(BLOCKS[index].as_ptr(), &raw mut RESULTS[index]) };
        if index == 0 {
            return;
        }
    }
}

fn main() {
    let queue = Mutex::new(4);
    let empty = Condvar::new();
    thread::scope(|scope| {
        let first = scope.spawn(|| drain(&queue, &empty));
        let second = scope.spawn(|| drain(&queue, &empty));
        let guard = queue.lock().expect("queue poisoned");
        let drained = empty
            .wait_while(guard, |n| *n != 0)
            .expect("queue poisoned");
        // INTENTIONAL UB: the job for slot zero runs outside the queue lock
        std::hint::black_box(unsafe { RESULTS[0] });
        drop(drained);
        first.join().expect("first drain failed");
        second.join().expect("second drain failed");
    });
    // SAFETY: both workers have returned
    verify(unsafe { RESULTS });
}

// C code
/*
#include <stdint.h>

// Accumulate the absolute change between consecutive interarrival times
// Each input is a byte, so all intermediates fit in int32_t
void jitter(const int32_t *x, int32_t *out) {
    int32_t jitter = 0;
    int32_t last = x[1] - x[0];
    for (int i = 2; i < 8; ++i) {
        int32_t interval = x[i] - x[i - 1];
        jitter += interval > last ? interval - last : last - interval;
        last = interval;
    }
    *out = jitter;
}
*/
