//! The Rust callback writes one byte while the parent writes through C
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u8) {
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

static uint8_t slots[3];
extern void visit(uint8_t *base);

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint8_t *slot = &slots[1];
    *slot = 24;
}
*/
