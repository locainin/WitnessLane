//! Rust selects the index for a C store while the parent reads the array
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
    fn respond(slot: *mut u32);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    // INTENTIONAL UB: the two accesses to slot 1 have no ordering edge
    let callback = thread::spawn(|| unsafe { run_callback() });
    unsafe { access_slots() };
    callback.join().expect("callback failed");
}

// C code
/*
#include <stdint.h>

static uint32_t slots[3];
extern void visit(uint32_t *base);

void respond(uint32_t *slot) {
    *slot = 35;
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint32_t *slot = &slots[1];
    (void)*slot;
}
*/
