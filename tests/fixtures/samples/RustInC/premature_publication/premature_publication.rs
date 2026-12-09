// Demonstrates a readiness signal published before its payload
// A C call separates the announcement from initialization
// The final check compares the observed state with the contract

//! C announces that a Rust-owned payload is ready before initializing it.
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Barrier;
use std::thread;
static READY: AtomicU32 = AtomicU32::new(0);
static PAYLOAD: AtomicU32 = AtomicU32::new(0);
static OBSERVED: Barrier = Barrier::new(2);
// ABI: C only invokes correctly typed callbacks and retains no pointers.
unsafe extern "C" {
    safe fn mx_publish(
        announce: extern "C" fn(),
        initialize: extern "C" fn(),
        meet: extern "C" fn(),
    );
}
extern "C" fn announce() {
    READY.store(1, Ordering::SeqCst);
}
extern "C" fn initialize() {
    PAYLOAD.store(42, Ordering::SeqCst);
}
extern "C" fn meet() {
    OBSERVED.wait();
}
fn main() {
    let observed = thread::scope(|scope| {
        scope.spawn(|| mx_publish(announce, initialize, meet));
        meet();
        let snapshot = (
            READY.load(Ordering::SeqCst),
            PAYLOAD.load(Ordering::SeqCst),
        );
        meet();
        snapshot
    });
    assert_eq!(
        observed, (1, 42),
        "ready preceded initialization: {observed:?}"
    );
}

/* C
void mx_publish(void (*announce)(void), void (*initialize)(void),
                void (*meet)(void)) {
    announce();
    meet();
    meet();
    initialize();
}
END C */
