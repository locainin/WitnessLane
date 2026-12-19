//! The first access completes before the barrier releases the second thread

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
    // SAFETY: the first access completes before the barrier releases the second thread
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    let phase = Barrier::new(2);
    thread::scope(|scope| {
        // SAFETY: the callback completes its access before releasing the other participant
        let callback = scope.spawn(|| {
            unsafe { run_callback() };
            phase.wait();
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
#include <stdlib.h>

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
    if (*slot != 35) abort();
}
*/
