// Rust stores a C-allocated pointer in an AtomicUsize, frees it via C FFI on a worker, then reads it
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

unsafe extern "C" {
    fn c_alloc_slot(value: u64) -> *mut u64;
    fn c_free_slot(ptr: *mut u64);
}

fn main() {
    let raw = unsafe { c_alloc_slot(42_u64) };
    assert!(!raw.is_null());
    let shared = Arc::new(AtomicUsize::new(raw as usize));
    let shared_worker = Arc::clone(&shared);
    let worker = thread::spawn(move || {
        let addr = shared_worker.load(Ordering::Acquire);
        unsafe { c_free_slot(addr as *mut u64) };
    });
    worker.join().unwrap();
    let val = unsafe { std::ptr::read_volatile(raw) };
    println!("val={val}");
}

/*
#include <stdint.h>
#include <stdlib.h>

uint64_t *c_alloc_slot(uint64_t value) {
    uint64_t *p = (uint64_t *)malloc(sizeof(*p));
    if (p) *p = value;
    return p;
}

void c_free_slot(uint64_t *ptr) {
    free(ptr);
}
*/
