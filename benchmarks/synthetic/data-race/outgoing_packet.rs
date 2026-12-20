//! The Rust callback fills the packet while the parent reads it in C
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u64) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(17);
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

static uint64_t slots[3];
extern void visit(uint64_t *base);

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint64_t *slot = &slots[1];
    (void)*slot;
}
*/
