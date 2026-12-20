//! The parent and child borrow the same mutex and may acquire it at different times

use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    safe fn increment();
    safe fn total() -> u32;
}

fn main() {
    let gate = Mutex::new(());
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let _guard = gate.lock().expect("worker lock");
            increment();
        });
        {
            let _guard = gate.lock().expect("parent lock");
            increment();
        }
        worker.join().expect("worker failed");
    });
    assert_eq!(total(), 2);
}

// C code
/*
#include <stdint.h>

static uint32_t sum;
void increment(void) { ++sum; }
uint32_t total(void) { return sum; }
*/
