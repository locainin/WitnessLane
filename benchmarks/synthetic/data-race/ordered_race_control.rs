//! Uses the same cross-language writes as the race case
//! Joins the C writer before the Rust host touches the scalar
//! Provides a ThreadSanitizer no-report control with real shared storage

use std::ptr;
use std::thread;

const WRITE_ROUNDS: u32 = 256;
static mut SHARED_COUNTER: u32 = 0;

unsafe extern "C" {
    fn lb_ordered_write(value: *mut u32);
}

fn main() {
    let worker = thread::spawn(|| {
        // SAFETY: the parent joins before it accesses the same static
        unsafe { lb_ordered_write(ptr::addr_of_mut!(SHARED_COUNTER)) };
    });
    worker.join().expect("C writer thread must finish");

    // The join orders the completed C phase before every access below
    for _ in 0..WRITE_ROUNDS {
        let value = ptr::addr_of_mut!(SHARED_COUNTER);
        // SAFETY: no other thread accesses the scalar during this phase
        let current = unsafe { value.read_volatile() };
        unsafe { value.write_volatile(current.wrapping_add(1)) };
    }

    // SAFETY: both write phases have completed and no worker remains
    let observed = unsafe { ptr::addr_of!(SHARED_COUNTER).read_volatile() };
    println!("ordered={observed}");
    if observed != 2 * WRITE_ROUNDS {
        std::process::exit(1);
    }
}

// C code
/*
#include <stdint.h>

enum { WRITE_ROUNDS = 256 };

void lb_ordered_write(uint32_t *value) {
    if (value == 0) return;

    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        // The Rust host joins this worker before its own write phase
        volatile uint32_t *slot = value;
        *slot = *slot + UINT32_C(1);
    }
}
*/
