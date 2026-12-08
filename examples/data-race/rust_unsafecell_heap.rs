use std::cell::UnsafeCell;
use std::sync::{Arc, Barrier};
use std::thread;

struct Shared(UnsafeCell<u64>);
unsafe impl Sync for Shared {}

fn main() {
    let s = Arc::new(Shared(UnsafeCell::new(0)));
    let bar = Arc::new(Barrier::new(2));
    let (s2, bar2) = (Arc::clone(&s), Arc::clone(&bar));
    let h = thread::Builder::new().name("racer".into()).spawn(move || {
        bar2.wait();
        for i in 0..32_u64 {
            unsafe { s2.0.get().write_volatile(i); }
        }
    }).unwrap();
    bar.wait();
    for i in 0..32_u64 {
        unsafe { s.0.get().write_volatile(i + 100); }
    }
    h.join().unwrap();
}
