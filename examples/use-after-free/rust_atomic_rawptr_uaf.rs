use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

fn main() {
    let raw = Box::into_raw(Box::new(42_u64));
    let shared = Arc::new(AtomicUsize::new(raw as usize));
    let shared_worker = Arc::clone(&shared);
    let worker = thread::spawn(move || {
        let addr = shared_worker.load(Ordering::Acquire);
        let boxed = unsafe { Box::from_raw(addr as *mut u64) };
        drop(boxed);
    });
    worker.join().unwrap();
    let val = unsafe { std::ptr::read_volatile(raw) };
    println!("val={val}");
}
