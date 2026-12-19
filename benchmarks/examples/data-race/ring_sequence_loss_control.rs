//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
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
