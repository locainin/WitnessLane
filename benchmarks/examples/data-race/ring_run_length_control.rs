//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn run_length(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [4, 4, 4, 2, 2, 2, 7, 7],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 1, 0, 1, 0, 1, 0, 1],
    [3, 1, 1, 2, 1, 1, 1, 7],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { run_length(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [6, 2, 16, 10]);
}

fn main() {
    let (send, receive) = sync_channel(2);
    let mut actual = [0; 4];
    thread::scope(|scope| {
        let producer = scope.spawn(move || {
            for block in &BLOCKS {
                let mut result = 0;
                measure(block, &mut result);
                // Moving each result through the bounded queue prevents premature reuse
                send.send(result).expect("queue closed");
            }
        });
        for slot in &mut actual {
            *slot = receive.recv().expect("short stream");
        }
        producer.join().expect("producer failed");
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Encode repeated bytes as one count and one value per run
// Each input is a byte, so all intermediates fit in int32_t
void run_length(const int32_t *x, int32_t *out) {
    int32_t size = 2;
    for (int i = 1; i < 8; ++i) {
        if (x[i] != x[i - 1]) size += 2;
    }
    *out = size;
}
*/
