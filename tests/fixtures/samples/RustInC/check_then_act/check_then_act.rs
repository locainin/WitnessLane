// Demonstrates a booking check split from the later claim
// C and Rust participate in the same shared-seat workflow
// The final check reports whether bookings exceed capacity

//! Atomic availability does not make a C/Rust booking transaction atomic.
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Barrier;
use std::thread;
static SEATS: AtomicU32 = AtomicU32::new(1);
static CHECKED: Barrier = Barrier::new(2);
// ABI: C invokes the supplied callbacks synchronously and retains none.
unsafe extern "C" {
    safe fn mx_seat_reserve(
        available: extern "C" fn() -> u32,
        claim: extern "C" fn(),
        meet: extern "C" fn(),
    ) -> u32;
}
extern "C" fn available() -> u32 {
    SEATS.load(Ordering::SeqCst)
}
extern "C" fn claim() {
    SEATS.store(0, Ordering::SeqCst);
}
extern "C" fn meet() {
    CHECKED.wait();
}
fn main() {
    let total = thread::scope(|scope| {
        let worker = scope.spawn(|| mx_seat_reserve(available, claim, meet));
        let booking = available();
        meet();
        if booking != 0 {
            claim();
        }
        booking + worker.join().expect("C booking worker panicked")
    });
    assert_eq!(total, 1, "accepted {total} bookings for one seat");
}

/* C
#include <stdint.h>
uint32_t mx_seat_reserve(uint32_t (*available)(void), void (*claim)(void),
                         void (*meet)(void)) {
    uint32_t open = available();
    meet();
    if (open != 0) {
        claim();
        return 1;
    }
    return 0;
}
END C */
