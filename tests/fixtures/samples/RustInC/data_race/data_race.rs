// Demonstrates concurrent accesses to one C-owned object
// C and Rust workers reach the shared value through an FFI pointer
// The sample provides an input for supported race detectors

//! Intentional UB: Rust and C concurrently write the same C-owned object.
use std::sync::Barrier;
use std::thread;
static START: Barrier = Barrier::new(2);
// ABI: Signatures match C. Mutating the returned object requires exclusion.
unsafe extern "C" {
    safe fn mx_race_pointer() -> *mut u32;
    fn mx_race_c(meet: extern "C" fn());
}
extern "C" fn meet() {
    START.wait();
}
fn main() {
    thread::scope(|scope| {
        scope.spawn(|| {
            // INTENTIONAL UB: this call races with the Rust pointer accesses.
            unsafe { mx_race_c(meet); }
        });
        let counter = mx_race_pointer();
        meet();
        for _ in 0_u32..100_000 {
            // INTENTIONAL UB: valid C storage, but concurrent unsynchronized writes.
            let previous = unsafe { counter.read_volatile() };
            // INTENTIONAL UB: the write has the same missing synchronization.
            unsafe { counter.write_volatile(previous.wrapping_add(1)); }
        }
    });
    eprintln!("writers finished; completion does not establish race freedom");
}

/* C
#include <stdint.h>
static volatile uint32_t completed;
volatile uint32_t *mx_race_pointer(void) { return &completed; }
void mx_race_c(void (*meet)(void)) {
    meet();
    for (uint32_t job = 0; job < 100000; ++job) ++completed;
}
END C */
