//! Join the writer of the overlapping slot before updating it
//! The accesses are ordered or disjoint

use std::ptr;
use std::thread;

static mut SLOTS: [u32; 4] = [0; 4];

unsafe extern "C" {
    fn peer_access(base: *mut u32);
}

fn main() {
    let first = thread::spawn(|| {
        // The accesses are ordered or disjoint
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(0)) };
    });
    let second = thread::spawn(|| {
        // The accesses are ordered or disjoint
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1)) };
    });
    first.join().expect("first worker failed");
    second.join().expect("second worker failed");
    // The accesses are ordered or disjoint
    unsafe { ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1).write_volatile(29) };
}

// C code
/*
#include <stdint.h>

void peer_access(uint32_t *base) {
    volatile uint32_t *slot = &base[0];
    *slot = 17;
}
*/
