//! The parent writes the reply while Rust forwards a read to C
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
    fn respond(slot: *mut u64);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u64) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    let phase = Barrier::new(2);
    thread::scope(|scope| {
        // INTENTIONAL UB: the barrier orders arrival only, leaving the two accesses unordered
        let callback = scope.spawn(|| {
            phase.wait();
            unsafe { run_callback() };
        });
        phase.wait();
        unsafe { access_slots() };
        callback.join().expect("callback failed");
    });
}

// C code
/*
#include <stdint.h>

static uint64_t slots[3];
extern void visit(uint64_t *base);

void respond(uint64_t *slot) {
    (void)*(volatile uint64_t *)slot;
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint64_t *slot = &slots[1];
    *slot = 24;
}
*/
