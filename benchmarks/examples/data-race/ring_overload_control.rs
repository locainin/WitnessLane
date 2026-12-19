//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn overload(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [75, 81, 82, 80, 83, 90, 92, 65],
    [80, 53, 50, 69, 73, 78, 80, 74],
    [81, 82, 83, 84, 85, 86, 87, 88],
    [87, 54, 80, 92, 91, 60, 82, 91],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { overload(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [3, 0, 8, 2]);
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

// Find the longest uninterrupted run above 80 percent utilization
// Each input is a byte, so all intermediates fit in int32_t
void overload(const int32_t *x, int32_t *out) {
    int32_t longest = 0, run = 0;
    for (int i = 0; i < 8; ++i) {
        run = x[i] > 80 ? run + 1 : 0;
        if (run > longest) longest = run;
    }
    *out = longest;
}
*/
