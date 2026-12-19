//! A third thread links two distinct barriers in publication order

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    static mut SAMPLE: u16;
    safe fn produce();
}

fn main() {
    let input = Barrier::new(2);
    let output = Barrier::new(2);
    thread::scope(|scope| {
        let writer = scope.spawn(|| {
            produce();
            input.wait();
        });
        let reader = scope.spawn(|| {
            output.wait();
            unsafe { (&raw const SAMPLE).read_volatile() }
        });
        input.wait();
        output.wait();
        writer.join().expect("producer failed");
        assert_eq!(reader.join().expect("consumer failed"), 73);
    });
}

// C code
/*
#include <stdint.h>

uint16_t SAMPLE;
void produce(void) {
    SAMPLE = 73;
}
*/
