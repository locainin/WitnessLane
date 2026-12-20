//! A nested worker decodes the payload while the coordinator lends it the frame

use std::thread;

unsafe extern "C" {
    fn decode(payload: *mut u8);
}

fn main() {
    let mut frame = [0u8; 4];
    thread::scope(|scope| {
        let coordinator = scope.spawn(|| {
            frame[..3].copy_from_slice(&[3, 4, 2]);
            thread::scope(|inner| {
                let codec = inner.spawn(|| {
                    // SAFETY: the decoder owns the first three bytes until the inner join
                    unsafe { decode(frame.as_mut_ptr()) };
                });
                codec.join().expect("decode failed");
            });
            frame[3] = frame[0] ^ frame[1] ^ frame[2];
        });
        coordinator.join().expect("coordinator failed");
    });
    assert_eq!(frame, [3, 7, 9, 13]);
}

// C code
/*
#include <stdint.h>

void decode(uint8_t *payload) {
    payload[1] += payload[0];
    payload[2] += payload[1];
}
*/
