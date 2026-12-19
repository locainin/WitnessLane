//! INTENTIONAL UB: the publisher writes after releasing both readers

use std::sync::{Arc, Barrier};
use std::thread;

unsafe extern "C" {
    static mut BULLETIN: u64;
    safe fn publish();
}

fn main() {
    // The barrier moves into shared storage before any thread waits
    let ready = Arc::new(Barrier::new(3));
    let mut readers = Vec::new();
    for _ in 0..2 {
        let subscription = Arc::clone(&ready);
        readers.push(thread::spawn(move || {
            subscription.wait();
            unsafe { (&raw const BULLETIN).read_volatile() }
        }));
    }
    ready.wait();
    publish();
    for reader in readers {
        let _ = reader.join().expect("subscriber failed");
    }
}

// C code
/*
#include <stdint.h>

uint64_t BULLETIN;
void publish(void) {
    BULLETIN = 109;
}
*/
