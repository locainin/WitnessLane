//! An offset into the foreign slice aliases the local target
//! INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge

use std::ptr;
use std::thread;

static mut SLOTS: [u32; 4] = [0; 4];

unsafe extern "C" {
    fn peer_access(base: *mut u32);
}

fn main() {
    let first = thread::spawn(|| {
        // INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge
        unsafe { peer_access(ptr::addr_of_mut!(SLOTS).cast::<u32>().add(1)) };
    });
    // INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge
    unsafe { ptr::addr_of_mut!(SLOTS).cast::<u32>().add(2).write_volatile(29) };
    first.join().expect("first worker failed");
}

// C code
/*
#include <stdint.h>

void peer_access(uint32_t *base) {
    volatile uint32_t *slot = &base[1];
    *slot = 17;
}
*/
