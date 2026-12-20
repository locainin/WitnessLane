//! The receiver returns two slots to the producer before copying the buffered values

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

static mut RING: [i32; 2] = [0; 2];

fn main() {
    let (send, receive) = sync_channel(0);
    let producer = thread::spawn(move || {
        for (i, block) in BLOCKS.iter().enumerate() {
            // The second batch wraps around and reuses both slots
            unsafe { usage_integral(block.as_ptr(), &raw mut RING[i % 2]) };
            if i == 1 {
                // The rendezvous confirms receipt of the range before the actual copy
                send.send(0..2).expect("queue closed");
            }
        }
    });
    let borrowed = receive.recv().expect("short stream");
    // INTENTIONAL UB: the producer can overwrite both borrowed entries
    for index in borrowed {
        std::hint::black_box(unsafe { RING[index] });
    }
    producer.join().expect("producer failed");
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
