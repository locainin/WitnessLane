//! Runs overlapping Rust and C writes on one Rust static scalar
//! Uses a barrier only before the conflicting accesses begin
//! Expects evidence from the separate ThreadSanitizer execution

use std::ptr;
use std::sync::Barrier;
use std::thread;

const WRITE_ROUNDS: u32 = 256;
static START: Barrier = Barrier::new(2);
static mut SHARED_COUNTER: u32 = 0;

unsafe extern "C" {
    fn lb_race_write(value: *mut u32);
}

fn main() {
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            START.wait();
            // INTENTIONAL UB: the parent writes the same static concurrently
            unsafe { lb_race_write(ptr::addr_of_mut!(SHARED_COUNTER)) };
        });

        START.wait();
        for _ in 0..WRITE_ROUNDS {
            let value = ptr::addr_of_mut!(SHARED_COUNTER);
            // INTENTIONAL UB: volatile does not make concurrent access atomic
            let current = unsafe { value.read_volatile() };
            // INTENTIONAL UB: the C worker can write between this read and write
            unsafe { value.write_volatile(current.wrapping_add(1)) };
        }

        worker.join().expect("C writer thread must finish");
    });

    // The earlier race makes this value diagnostic output only
    let observed = unsafe { ptr::addr_of!(SHARED_COUNTER).read_volatile() };
    println!("observed={observed}");
}

// C code
/*
#include <stdint.h>

enum { WRITE_ROUNDS = 256 };

void lb_race_write(uint32_t *value) {
    if (value == 0) return;

    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        // INTENTIONAL UB: the Rust thread accesses this scalar concurrently
        volatile uint32_t *slot = value;
        *slot = *slot + UINT32_C(1);
    }
}
*/
