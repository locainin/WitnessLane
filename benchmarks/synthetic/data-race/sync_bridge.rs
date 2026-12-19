//! INTENTIONAL UB: reversing the two meetings leaves producer and consumer unordered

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
        output.wait();
        input.wait();
        writer.join().expect("producer failed");
        let _ = reader.join().expect("consumer failed");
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
