//! Publish the value before starting both readers
//! The accesses are ordered or disjoint

use std::ptr;
use std::thread;

static mut SLOTS: [u32; 4] = [0; 4];

unsafe extern "C" {
    fn peer_access(base: *mut u32);
}

fn main() {
    // The accesses are ordered or disjoint
    unsafe { ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1).write_volatile(29) };
    let first = thread::spawn(|| {
        // The accesses are ordered or disjoint
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1)) };
    });
    let second = thread::spawn(|| {
        // The accesses are ordered or disjoint
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1)) };
    });
    first.join().expect("first worker failed");
    second.join().expect("second worker failed");
}

// C code
/*
#include <stdint.h>

void peer_access(uint32_t *base) {
    volatile uint32_t *slot = &base[0];
    (void)*slot;
}
*/
