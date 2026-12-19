//! A callback reads one byte in C while the second worker updates the array
//! INTENTIONAL UB: both threads access the same slot without ordering a write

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
    // INTENTIONAL UB: the two accesses to slot 1 have no ordering edge
    let callback = thread::spawn(|| unsafe { run_callback() });
    let local = thread::spawn(|| unsafe { access_slots() });
    callback.join().expect("callback failed");
    local.join().expect("local worker failed");
}

// C code
/*
#include <stdint.h>

static uint8_t slots[3];
extern void visit(uint8_t *base);

void respond(uint8_t *slot) {
    (void)*(volatile uint8_t *)slot;
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint8_t *slot = &slots[1];
    *slot = *slot + 2;
}
*/
