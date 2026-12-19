//! INTENTIONAL UB: a consumer reads before the producer has published that item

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
        for _ in 0..4 {
            let _ = unsafe { (&raw const ITEM).read_volatile() };
            channel.wait();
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
