//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn usage_integral(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [1, 4, 2, 3, 9, 5, 1, 6],
    [4, 2, 0, 3, 1, 3, 8, 1],
    [2, 6, 1, 6, 0, 0, 3, 6],
    [6, 0, 9, 1, 2, 2, 5, 5],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { usage_integral(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [61, 19, 36, 38]);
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

// Integrate four rate samples weighted by their respective durations
// Each input is a byte, so all intermediates fit in int32_t
void usage_integral(const int32_t *x, int32_t *out) {
    int32_t total = 0;
    for (int i = 0; i < 8; i += 2) {
        total += x[i] * x[i + 1];
    }
    *out = total;
}
*/
