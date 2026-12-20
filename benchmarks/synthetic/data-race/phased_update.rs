//! Two workers leave the barrier and update the same counter in different languages
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::sync::Barrier;
use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u16) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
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

static uint16_t slots[3];
extern void visit(uint16_t *base);

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint16_t *slot = &slots[1];
    *slot = 24;
}
*/
