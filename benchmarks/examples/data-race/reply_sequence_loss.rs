//! The server acknowledges the last request before storing its reply

use std::sync::{Condvar, Mutex};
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

static mut ANSWER: i32 = 0;

fn main() {
    let request = Mutex::new(None::<usize>);
    let changed = Condvar::new();
    thread::scope(|scope| {
        let server = scope.spawn(|| {
            let mut state = request.lock().expect("request poisoned");
            loop {
                state = changed
                    .wait_while(state, |s| s.is_none())
                    .expect("request poisoned");
                let index = state.take().expect("pending request");
                changed.notify_one();
                if index == 0 {
                    // The shutdown path drops the lock before calculating the final answer
                    drop(state);
                    unsafe { sequence_loss(BLOCKS[0].as_ptr(), &raw mut ANSWER) };
                    return;
                }
                // SAFETY: the request lock still excludes the reader for other replies
                unsafe { sequence_loss(BLOCKS[index].as_ptr(), &raw mut ANSWER) };
            }
        });
        let mut state = request.lock().expect("request poisoned");
        for index in (0..4).rev() {
            *state = Some(index);
            changed.notify_one();
            state = changed
                .wait_while(state, |s| s.is_some())
                .expect("request poisoned");
            // INTENTIONAL UB: a cleared request no longer guarantees a completed reply
            std::hint::black_box(unsafe { ANSWER });
        }
        drop(state);
        server.join().expect("server failed");
    });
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
