// Demonstrates a shared dispatch field passed to C and Rust
// Separate workers update that field through the same pointer
// The sample provides source locations for race evidence

// This program deliberately races for detector testing
use std::ptr::addr_of_mut;
use std::sync::Barrier;
use std::thread;

#[repr(C)]
struct Dispatch {
    batch: u32,
    ready: u32,
    checksum: u32,
}

static mut ORDER: Dispatch = Dispatch {
    batch: 91,
    ready: 3,
    checksum: 77,
};
static START: Barrier = Barrier::new(2);

unsafe extern "C" {
    fn dispatch_c_add(ready: *mut u32);
}

#[unsafe(no_mangle)]
#[inline(never)]
/// # Safety
/// `ready` must be valid, aligned, and exclusively accessible until the call ends
pub unsafe extern "C" fn dispatch_rust_add(ready: *mut u32) {
    // Deliberate race: the C worker can update this address at the same time
    unsafe {
        let before = ready.read_volatile();
        ready.write_volatile(before + 7);
    }
}

fn main() {
    thread::scope(|scope| {
        scope.spawn(|| {
            START.wait();
            // Deliberate race with the Rust update
            unsafe { dispatch_c_add(addr_of_mut!((*addr_of_mut!(ORDER)).ready)) };
        });
        START.wait();
        // Deliberate race with the C update
        unsafe { dispatch_rust_add(addr_of_mut!((*addr_of_mut!(ORDER)).ready)) };
    });
    // The earlier concurrent accesses already make this run undefined
    let ready = unsafe { addr_of_mut!((*addr_of_mut!(ORDER)).ready).read_volatile() };
    println!("ready={ready}");
}

/*
#include <stdint.h>

__attribute__((noinline)) void dispatch_c_add(uint32_t *ready) {
    uint32_t before = *(volatile uint32_t *)ready;
    *(volatile uint32_t *)ready = before + 5;
}
*/
