//! The consumer acknowledges each item before the next write reuses the slot

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    static mut ITEM: u32;
    safe fn next_item(index: u32);
}

fn main() {
    let channel = Barrier::new(2);
    thread::scope(|scope| {
        let writer = scope.spawn(|| {
            for index in 1..=4 {
                next_item(index);
                channel.wait();
                channel.wait();
            }
        });
        for expected in 11..=14 {
            channel.wait();
            let item = unsafe { (&raw const ITEM).read_volatile() };
            assert_eq!(item, expected);
            channel.wait();
        }
        writer.join().expect("stream failed");
    });
}

// C code
/*
#include <stdint.h>

uint32_t ITEM;

void next_item(uint32_t index) {
    ITEM = index + 10;
}
*/
