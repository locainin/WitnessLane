//! Starts Rust and C writes together on partially overlapping storage
//! The wide Rust write covers the upper half written by C

use std::ptr;
use std::sync::Barrier;
use std::thread;

const WRITE_ROUNDS: u32 = 128;
static START: Barrier = Barrier::new(2);

#[repr(C)]
union SharedWord {
    wide: u32,
    halves: [u16; 2],
}

static mut WORD: SharedWord = SharedWord { wide: 0 };

unsafe extern "C" {
    fn lb_partial_race(storage: *mut u8);
}

fn main() {
    thread::scope(|scope| {
        let worker = scope.spawn(|| {
            START.wait();
            // INTENTIONAL UB: the C write overlaps the host's wide write
            unsafe { lb_partial_race(ptr::addr_of_mut!(WORD).cast::<u8>()) };
        });

        START.wait();
        for round in 0..WRITE_ROUNDS {
            let wide = ptr::addr_of_mut!(WORD).cast::<u32>();
            // INTENTIONAL UB: volatile retains the write without ordering it
            unsafe { wide.write_volatile(round) };
        }

        worker.join().expect("C writer thread must finish");
    });

    // The earlier race makes this value diagnostic output only
    let observed = unsafe { ptr::addr_of!(WORD).cast::<u32>().read_volatile() };
    println!("observed={observed}");
}

// C code
/*
#include <stdint.h>

enum { WRITE_ROUNDS = 128 };

union shared_word {
    uint32_t wide;
    uint16_t halves[2];
};

void lb_partial_race(unsigned char *storage) {
    union shared_word *word = (union shared_word *)storage;
    volatile uint16_t *half = &word->halves[1];
    for (uint16_t round = 0; round < WRITE_ROUNDS; ++round) {
        // INTENTIONAL UB: the Rust writer also covers these two bytes
        *half = round;
    }
}
*/
