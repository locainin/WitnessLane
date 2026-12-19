//! A two-slot FIFO applies backpressure while the receiver drains results in order

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn alarm_edges(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [3, 4, 5, 6, 8, 12, 1, 0],
    [0, 5, 0, 5, 0, 5, 0, 5],
    [1, 2, 3, 8, 9, 0, 8, 3],
    [7, 7, 7, 7, 7, 7, 7, 7],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { alarm_edges(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [2, 4, 0, 1]);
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

// Count rising edges of alarm bit 2 with the line initially low
// Each input is a byte, so all intermediates fit in int32_t
void alarm_edges(const int32_t *x, int32_t *out) {
    int32_t alarms = 0;
    int32_t previous = 0;
    for (int i = 0; i < 8; ++i) {
        int32_t active = x[i] & 4;
        if (active && !previous) ++alarms;
        previous = active;
    }
    *out = alarms;
}
*/
