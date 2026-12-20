//! The parent sizes the merged frame from the other shard before joining its worker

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

static mut LEFT: [i32; 2] = [0; 2];

fn main() {
    let worker = thread::spawn(|| {
        // The worker fills both lengths in the shared shard
        unsafe {
            escape_length(BLOCKS[0].as_ptr(), &raw mut LEFT[0]);
            escape_length(BLOCKS[1].as_ptr(), &raw mut LEFT[1]);
        }
    });
    let mut right = [0; 2];
    for (block, out) in BLOCKS[2..].iter().zip(&mut right) {
        // SAFETY: only the parent can access the right shard
        unsafe { escape_length(block.as_ptr(), out) };
    }
    // INTENTIONAL UB: the bulk copy can overlap the writes to the left shard
    let snapshot = unsafe { LEFT };
    worker.join().expect("measurement failed");
    let total: i64 = snapshot.into_iter().chain(right).map(i64::from).sum();
    std::hint::black_box(total);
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
