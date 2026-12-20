//! Two subscribers read the value published before a three-party barrier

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
    publish();
    ready.wait();
    for reader in readers {
        assert_eq!(reader.join().expect("subscriber failed"), 109);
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
