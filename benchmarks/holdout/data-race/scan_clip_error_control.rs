//! A split prefix scan carries the left partial total into the right segment

use std::sync::mpsc::sync_channel;
use std::thread;

unsafe extern "C" {
    fn clip_error(input: *const i32, out: *mut i32);
}

const BLOCKS: [[i32; 8]; 4] = [
    [-3, 2, 5, 6, -1, -5, 8, 4],
    [8, 4, 0, -4, -8, -4, 0, 4],
    [0, 0, 3, -1, -1, 3, 0, 0],
    [-9, 7, -5, 3, -1, 0, 6, -8],
];

fn measure(block: &[i32; 8], out: &mut i32) {
    // SAFETY: C reads exactly one bounded block and writes the exclusive output
    unsafe { clip_error(block.as_ptr(), out) };
}

fn verify(actual: [i32; 4]) {
    assert_eq!(actual, [8, 16, 16, 31]);
}

fn scan_pair(offset: usize, out: &mut [i32]) {
    measure(&BLOCKS[offset], &mut out[0]);
    measure(&BLOCKS[offset + 1], &mut out[1]);
    out[1] += out[0];
}

fn main() {
    let mut actual = [0; 4];
    let (left, right) = actual.split_at_mut(2);
    let (send, receive) = sync_channel(0);
    thread::scope(|scope| {
        let worker = scope.spawn(move || {
            scan_pair(2, right);
            // The carry crosses the channel only after both segments finish local work
            let carry: i32 = receive.recv().expect("missing carry");
            for value in right {
                *value += carry;
            }
        });
        scan_pair(0, left);
        send.send(left[1]).expect("right scan stopped");
        worker.join().expect("scan failed");
    });
    verify(actual);
}

// C code
/*
#include <stdint.h>

// Accumulate distortion from symmetric clipping at amplitude four
// Each input is between -9 and 9, so all intermediates fit in int32_t
void clip_error(const int32_t *x, int32_t *out) {
    int32_t error = 0;
    for (int i = 0; i < 8; ++i) {
        if (x[i] > 4)
            error += x[i] - 4;
        else if (x[i] < -4)
            error += -4 - x[i];
    }
    *out = error;
}
*/
