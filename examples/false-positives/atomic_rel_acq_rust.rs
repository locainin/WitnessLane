use std::cell::UnsafeCell;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;

struct Channel {
    ready: AtomicU32,
    data: UnsafeCell<u64>,
}
unsafe impl Sync for Channel {}

fn main() {
    let ch = Arc::new(Channel {
        ready: AtomicU32::new(0),
        data: UnsafeCell::new(0),
    });
    let ch2 = Arc::clone(&ch);
    let h = thread::spawn(move || {
        while ch2.ready.load(Ordering::Acquire) == 0 {}
        let v = unsafe { ch2.data.get().read_volatile() };
        assert_eq!(v, 777);
    });
    unsafe { ch.data.get().write_volatile(777); }
    ch.ready.store(1, Ordering::Release);
    h.join().unwrap();
}
