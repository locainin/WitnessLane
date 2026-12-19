//! The workers access adjacent elements without overlapping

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
    // SAFETY: the workers access adjacent elements without overlapping
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    // SAFETY: the callback uses slot 1 and the C access uses slot 2
    let callback = thread::spawn(|| unsafe { run_callback() });
    let local = thread::spawn(|| unsafe { access_slots() });
    callback.join().expect("callback failed");
    local.join().expect("local worker failed");
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

static uint8_t slots[3];
extern void visit(uint8_t *base);

void respond(uint8_t *slot) {
    if (*(volatile uint8_t *)slot != 0) abort();
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint8_t *slot = &slots[2];
    *slot = *slot + 2;
}
*/
