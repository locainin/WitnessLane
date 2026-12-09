// Demonstrates callback reentry while a Rust mutex is held
// Rust calls C, which calls back before the first lock is released
// The blocked callback provides evidence for wait analysis

//! Rust -> C -> Rust reenters a still-held mutex on the same thread.
use std::sync::Mutex;
static STATION: Mutex<()> = Mutex::new(());
// ABI: C invokes this non-null C-ABI callback synchronously exactly once.
unsafe extern "C" {
    safe fn mx_notify(callback: extern "C" fn());
}
extern "C" fn observe() {
    eprintln!("C called back into Rust before Rust released STATION");
    let _guard = STATION.lock().expect("station lock poisoned");
}
fn main() {
    let guard = STATION.lock().expect("station lock poisoned");
    mx_notify(observe);
    drop(guard);
}

/* C
void mx_notify(void (*callback)(void)) {
    callback();
}
END C */
