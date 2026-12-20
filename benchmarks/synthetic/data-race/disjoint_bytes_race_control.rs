//! Starts Rust and C writes to adjacent bytes in the same array
//! Each thread owns one byte and neither write overlaps the other

use std::ptr;
use std::sync::Barrier;
use std::thread;

const WRITE_ROUNDS: u8 = 128;
static START: Barrier = Barrier::new(2);
static mut SHARED_BYTES: [u8; 2] = [0; 2];

unsafe extern "C" {
    fn lb_disjoint_race(bytes: *mut u8);
}

fn main() {
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            START.wait();
            // SAFETY: the C unit writes only the second byte
            unsafe { lb_disjoint_race(ptr::addr_of_mut!(SHARED_BYTES).cast::<u8>()) };
        });

        START.wait();
        for round in 0..WRITE_ROUNDS {
            let first = ptr::addr_of_mut!(SHARED_BYTES).cast::<u8>();
            // SAFETY: this thread owns the separate first byte
            unsafe { first.write_volatile(round) };
        }
        worker.join().expect("C writer thread must finish");
    });

    // SAFETY: both writers have finished before the array is read
    let bytes = unsafe { ptr::addr_of!(SHARED_BYTES).read_volatile() };
    println!("bytes={},{}", bytes[0], bytes[1]);
    if bytes != [WRITE_ROUNDS - 1; 2] {
        std::process::exit(1);
    }
}

// C code
/*
#include <stdint.h>

enum { WRITE_ROUNDS = 128 };

void lb_disjoint_race(uint8_t *bytes) {
    volatile uint8_t *second = &bytes[1];
    for (uint8_t round = 0; round < WRITE_ROUNDS; ++round) {
        // The Rust host writes only the separate first byte
        *second = round;
    }
}
*/
