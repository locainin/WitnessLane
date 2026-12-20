//! Both accesses use the same mutex

use std::sync::Mutex;
use std::thread;

unsafe extern "C" {
    fn run_callback();
    fn access_slots();
    fn respond(slot: *mut u64);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u64) {
    // SAFETY: both accesses use the same mutex
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}

fn main() {
    let gate = Mutex::new(());
    thread::scope(|scope| {
        // SAFETY: both accesses hold the same Rust mutex for the full C call
        let callback = scope.spawn(|| {
            let _guard = gate.lock().expect("callback lock poisoned");
            unsafe { run_callback() };
        });
        let local = scope.spawn(|| {
            let _guard = gate.lock().expect("local lock poisoned");
            unsafe { access_slots() };
        });
        callback.join().expect("callback failed");
        local.join().expect("local worker failed");
    });
}

// C code
/*
#include <stdint.h>

static uint64_t slots[3];
extern void visit(uint64_t *base);

void respond(uint64_t *slot) {
    *slot = 35;
}

void run_callback(void) {
    visit(slots);
}

void access_slots(void) {
    volatile uint64_t *slot = &slots[1];
    *slot = *slot + 2;
}
*/
