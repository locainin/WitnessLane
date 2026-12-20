//! The first worker finishes before the second access

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
    fn respond(slot: *mut u16);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u16) {
    // SAFETY: the first worker finishes before the second access
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    // SAFETY: joining the callback orders the second access
    let callback = thread::spawn(|| unsafe { run_callback() });
    callback.join().expect("callback failed");
    unsafe { access_slots() };
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

static uint16_t slots[3];
extern void visit(uint16_t *base);

void respond(uint16_t *slot) {
    if (*(volatile uint16_t *)slot != 0) abort();
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint16_t *slot = &slots[1];
    *slot = 24;
}
*/
