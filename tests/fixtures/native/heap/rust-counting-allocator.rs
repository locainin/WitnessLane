#![deny(warnings)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);
static RELEASES: AtomicUsize = AtomicUsize::new(0);
struct Counting;

// SAFETY: Each operation forwards the original pointer and layout to System
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        // SAFETY: The caller supplies a valid allocation layout
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        RELEASES.fetch_add(1, Ordering::Relaxed);
        // SAFETY: The pointer and layout are forwarded unchanged
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn main() {
    let before_allocations = ALLOCATIONS.load(Ordering::Relaxed);
    let before_releases = RELEASES.load(Ordering::Relaxed);
    let value = Box::new(std::hint::black_box(42_u64));
    let observed = std::hint::black_box(*value);
    drop(value);
    let allocations = ALLOCATIONS.load(Ordering::Relaxed) - before_allocations;
    let releases = RELEASES.load(Ordering::Relaxed) - before_releases;
    assert_eq!((observed, allocations, releases), (42, 1, 1));
    println!("value={observed} allocations={allocations} releases={releases}");
}
