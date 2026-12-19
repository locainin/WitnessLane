//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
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
