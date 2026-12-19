//! Starts a Rust reader and a C writer on the same scalar
//! The start barrier does not order their later accesses

use std::ptr;
use std::sync::Barrier;
use std::thread;

const ACCESS_ROUNDS: u32 = 128;
static START: Barrier = Barrier::new(2);
static mut SHARED_VALUE: u32 = 0;

unsafe extern "C" {
    fn lb_read_race(value: *mut u32);
}

fn main() {
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            START.wait();
            // INTENTIONAL UB: the Rust thread reads this value concurrently
            unsafe { lb_read_race(ptr::addr_of_mut!(SHARED_VALUE)) };
        });

        START.wait();
        let mut total = 0_u32;
        for _ in 0..ACCESS_ROUNDS {
            // INTENTIONAL UB: volatile does not order this read with the writer
            let value = unsafe { ptr::addr_of!(SHARED_VALUE).read_volatile() };
            total = total.wrapping_add(value);
        }

        worker.join().expect("C writer thread must finish");
        println!("observed={total}");
    });
}

// C code
/*
#include <stdint.h>

enum { ACCESS_ROUNDS = 128 };

void lb_read_race(uint32_t *value) {
    volatile uint32_t *slot = value;
    for (uint32_t round = 0; round < ACCESS_ROUNDS; ++round) {
        // INTENTIONAL UB: the Rust reader can access the scalar concurrently
        *slot = round;
    }
}
*/
