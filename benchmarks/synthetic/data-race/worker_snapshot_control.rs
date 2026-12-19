//! The first worker finishes before the second access

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // SAFETY: the first worker finishes before the second access
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
    }
}

fn main() {
    // SAFETY: joining the callback orders the second access
    let callback = thread::spawn(|| unsafe { run_callback() });
    callback.join().expect("callback failed");
    let local = thread::spawn(|| unsafe { access_slots() });
    local.join().expect("local worker failed");
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[3];
extern void visit(uint32_t *base);

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint32_t *slot = &slots[1];
    if (*slot != 1) abort();
}
*/
