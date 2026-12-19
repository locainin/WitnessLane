//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn retransmission(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [6, 2, 3, 6, 9, 2, 1, 3],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [7, 7, 8, 9, 1, 2, 3, 6],
    [9, 4, 2, 5, 1, 8, 7, 4],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { retransmission(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [4, 0, 2, 8]);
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

// Locate the first repeated packet ID using a one-based position or zero if absent
// Each input is a byte, so all intermediates fit in int32_t
void retransmission(const int32_t *x, int32_t *out) {
    *out = 0;
    for (int i = 1; i < 8; ++i) {
        for (int j = 0; j < i; ++j) {
            if (x[i] == x[j]) {
                *out = i + 1;
                return;
            }
        }
    }
}
*/
