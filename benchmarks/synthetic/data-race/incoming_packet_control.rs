//! The parent initializes the slot before spawning the reader

use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u16) {
    // SAFETY: the parent initializes the slot before spawning the reader
    unsafe {
        let slot = base.add(1);
        assert_eq!(slot.read_volatile(), 24);
    }
}

fn main() {
    // SAFETY: the parent writes the slot before starting the reader
    unsafe { access_slots() };
    let callback = thread::spawn(|| unsafe { run_callback() });
    callback.join().expect("callback failed");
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
