//! The parent updates a counter while a Rust worker reads it after the barrier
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
pub unsafe extern "C" fn visit(base: *mut u32) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        let _ = slot.read_volatile();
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

static uint32_t slots[3];
extern void visit(uint32_t *base);

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint32_t *slot = &slots[1];
    *slot = *slot + 2;
}
*/
