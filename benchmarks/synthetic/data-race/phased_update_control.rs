//! The first access completes before the barrier releases the second thread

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
    // SAFETY: the first access completes before the barrier releases the second thread
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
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
