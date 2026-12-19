//! Forms a current three-thread cycle using private Rust standard mutexes
//! Calls C after each first acquisition without sharing any lock address
//! Requires a frozen three-edge wait witness rather than a timeout alone

use std::sync::{Barrier, Mutex};
use std::thread;

// Each worker owns one private lock before any second request can start
static ALPHA: Mutex<()> = Mutex::new(());
static BETA: Mutex<()> = Mutex::new(());
static GAMMA: Mutex<()> = Mutex::new(());
static FIRST_LOCKS_HELD: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn lb_std_cycle_noise(member: u32) -> u32;
}

fn main() {
    thread::scope(|scope| {
        let worker_1 = scope.spawn(|| {
            // Keep alpha while crossing into C and requesting beta
            let _alpha = ALPHA.lock().expect("alpha lock poisoned");
            assert_eq!(lb_std_cycle_noise(1), 0x9e37, "alpha noise mismatch");
            FIRST_LOCKS_HELD.wait();
            let _beta = BETA.lock().expect("beta lock poisoned");
        });
        let worker_2 = scope.spawn(|| {
            // Keep beta while crossing into C and requesting gamma
            let _beta = BETA.lock().expect("beta lock poisoned");
            assert_eq!(lb_std_cycle_noise(2), 0x13c6e, "beta noise mismatch");
            FIRST_LOCKS_HELD.wait();
            let _gamma = GAMMA.lock().expect("gamma lock poisoned");
        });
        let worker_3 = scope.spawn(|| {
            // Keep gamma while crossing into C and requesting alpha
            let _gamma = GAMMA.lock().expect("gamma lock poisoned");
            assert_eq!(lb_std_cycle_noise(3), 0x1daa5, "gamma noise mismatch");
            FIRST_LOCKS_HELD.wait();
            let _alpha = ALPHA.lock().expect("alpha lock poisoned");
        });

        // Wait for native thread teardown before the host exits
        worker_1.join().expect("worker 1 failed");
        worker_2.join().expect("worker 2 failed");
        worker_3.join().expect("worker 3 failed");
    });
}

// C code
/*
#include <stdint.h>

// This call carries a scalar and cannot expose any Rust mutex
uint32_t lb_std_cycle_noise(uint32_t member) {
    return member * UINT32_C(0x9e37);
}
*/
