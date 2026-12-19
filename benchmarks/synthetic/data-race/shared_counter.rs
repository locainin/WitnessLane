//! The Rust callback and C parent increment a counter under different mutexes
//! INTENTIONAL UB: both threads access the same slot without ordering a write

use std::sync::Mutex;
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
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
    }
}

fn main() {
    let gate = Mutex::new(());
    let other = Mutex::new(());
    thread::scope(|scope| {
        // INTENTIONAL UB: the two guards protect different mutexes
        let callback = scope.spawn(|| {
            let _guard = gate.lock().expect("callback lock poisoned");
            unsafe { run_callback() };
        });
        {
            let _guard = other.lock().expect("local lock poisoned");
            unsafe { access_slots() };
        }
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
