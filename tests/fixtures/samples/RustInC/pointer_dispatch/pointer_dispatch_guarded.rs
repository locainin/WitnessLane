// Demonstrates a shared dispatch field protected by a mutex
// C and Rust updates use the same guard across the boundary
// The final assertion checks that both updates were retained

// Both updates hold the same mutex across the language boundary
use std::sync::{Barrier, Mutex};
use std::thread;

#[repr(C)]
struct Dispatch {
    batch: u32,
    ready: u32,
    checksum: u32,
}

static ORDER: Mutex<Dispatch> = Mutex::new(Dispatch {
    batch: 91,
    ready: 3,
    checksum: 77,
});
static START: Barrier = Barrier::new(2);

unsafe extern "C" {
    fn dispatch_c_add(ready: *mut u32);
}

#[unsafe(no_mangle)]
#[inline(never)]
/// # Safety
/// `ready` must be valid, aligned, and exclusively accessible until the call ends
pub unsafe extern "C" fn dispatch_rust_add(ready: *mut u32) {
    // The caller holds the shared mutex for this operation
    unsafe {
        let before = ready.read_volatile();
        ready.write_volatile(before + 7);
    }
}

fn main() {
    thread::scope(|scope| {
        scope.spawn(|| {
            START.wait();
            let mut order = ORDER.lock().expect("dispatch mutex poisoned");
            // The guard keeps this field exclusive until the C call returns
            unsafe { dispatch_c_add(&raw mut order.ready) };
        });
        START.wait();
        let mut order = ORDER.lock().expect("dispatch mutex poisoned");
        // The same mutex protects the Rust update
        unsafe { dispatch_rust_add(&raw mut order.ready) };
    });
    let ready = ORDER.lock().expect("dispatch mutex poisoned").ready;
    println!("ready={ready}");
    assert_eq!(ready, 15, "both dispatch changes must be included");
}

/*
#include <stdint.h>

__attribute__((noinline)) void dispatch_c_add(uint32_t *ready) {
    uint32_t before = *(volatile uint32_t *)ready;
    *(volatile uint32_t *)ready = before + 5;
}
*/
