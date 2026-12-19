//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn escape_length(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [125, 126, 1, 2, 0, 9, 4, 250],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [126, 126, 125, 125, 126, 125, 125, 126],
    [1, 0, 126, 0, 4, 7, 6, 1],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { escape_length(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [10, 8, 16, 9]);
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

// Count bytes after escaping every frame delimiter and escape byte
// Each input is a byte, so all intermediates fit in int32_t
void escape_length(const int32_t *x, int32_t *out) {
    int32_t length = 0;
    for (int i = 0; i < 8; ++i) {
        length += (x[i] == 125 || x[i] == 126) ? 2 : 1;
    }
    *out = length;
}
*/
