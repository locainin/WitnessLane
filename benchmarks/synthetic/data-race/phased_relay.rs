//! The Rust callback forwards a write to C while a second worker reads the result
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
    fn respond(slot: *mut u8);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u8) {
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
        let local = scope.spawn(|| {
            phase.wait();
            unsafe { access_slots() };
        });
        callback.join().expect("callback failed");
        local.join().expect("local worker failed");
    });
}

// C code
/*
#include <stdint.h>

static uint8_t slots[3];
extern void visit(uint8_t *base);

void respond(uint8_t *slot) {
    *slot = 35;
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint8_t *slot = &slots[1];
    (void)*slot;
}
*/
