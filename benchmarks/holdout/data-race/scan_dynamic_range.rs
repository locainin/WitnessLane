//! The right scan caches its carry before waiting for the left prefix

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn dynamic_range(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

static mut PREFIX: [i32; 4] = [0; 4];

fn scan_pair(i: usize) {
    // The halves have disjoint writers but the right worker also reads the carry
    unsafe {
        dynamic_range(BLOCKS[i].as_ptr(), &raw mut PREFIX[i]);
        dynamic_range(BLOCKS[i + 1].as_ptr(), &raw mut PREFIX[i + 1]);
        PREFIX[i + 1] += PREFIX[i];
    }
}

fn main() {
    let (send, receive) = sync_channel(0);
    let right = thread::spawn(move || {
        scan_pair(2);
        // INTENTIONAL UB: the later rendezvous cannot order this speculative read
        let carry = unsafe { PREFIX[1] };
        receive.recv().expect("missing notification");
        for i in 2..4 {
            // SAFETY: the right worker owns these two local prefix values
            let value = unsafe { PREFIX[i] };
            std::hint::black_box(i64::from(value) + i64::from(carry));
        }
    });
    scan_pair(0);
    send.send(()).expect("right scan stopped");
    right.join().expect("scan failed");
}

// C code
/*
#include <stdint.h>

// Compute the peak-to-peak amplitude including both polarities
// Each input is between -9 and 9, so all intermediates fit in int32_t
void dynamic_range(const int32_t *x, int32_t *out) {
    int32_t low = x[0], high = x[0];
    for (int i = 1; i < 8; ++i) {
        if (x[i] < low) low = x[i];
        if (x[i] > high) high = x[i];
    }
    *out = high - low;
}
*/
