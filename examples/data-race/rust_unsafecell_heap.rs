// Rust UnsafeCell heap allocation mutated concurrently by Rust and C FFI
use std::cell::UnsafeCell;
use std::sync::{Arc, Barrier};
use std::thread;

struct Shared(UnsafeCell<u64>);
unsafe impl Sync for Shared {}

unsafe extern "C" {
    fn c_write_cell(ptr: *mut u64);
}

fn main() {
    let s = Arc::new(Shared(UnsafeCell::new(0)));
    let bar = Arc::new(Barrier::new(2));
    let (s2, bar2) = (Arc::clone(&s), Arc::clone(&bar));
    let h = thread::Builder::new().name("racer".into()).spawn(move || {
        bar2.wait();
        unsafe { c_write_cell(s2.0.get()) };
    }).unwrap();
    bar.wait();
    for i in 0..64_u64 {
        unsafe { s.0.get().write_volatile(i + 100) };
    }
    h.join().unwrap();
}

/*
#include <stdint.h>

void c_write_cell(uint64_t *ptr) {
    if (!ptr) return;
    volatile uint64_t *p = ptr;
    for (uint64_t i = 0; i < 64; ++i) {
        *p = i;
    }
}
*/
