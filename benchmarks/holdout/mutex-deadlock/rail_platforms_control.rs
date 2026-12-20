//! Replace provisional platform bookings using line and direction from the timetable
//! Dependency path through a_in -> b_in -> c_in -> a_in
//! Dependency path through a_out -> b_out -> c_out -> a_out
//! Release b_in and c_out before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static A_IN: Mutex<()> = Mutex::new(());
static B_IN: Mutex<()> = Mutex::new(());
static C_IN: Mutex<()> = Mutex::new(());
static A_OUT: Mutex<()> = Mutex::new(());
static B_OUT: Mutex<()> = Mutex::new(());
static C_OUT: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(6);

unsafe extern "C" {
    safe fn platform(service: u32) -> u32;
}

const EXPECTED: [u32; 6] = [1, 2, 0, 4, 5, 3];
const ORIGINAL: [u32; 6] = [10, 20, 30, 11, 21, 31];
const INPUTS: [u32; 6] = [20, 30, 10, 21, 31, 11];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => A_IN.lock().expect("a_in lock poisoned"),
        1 => B_IN.lock().expect("b_in lock poisoned"),
        2 => C_IN.lock().expect("c_in lock poisoned"),
        3 => A_OUT.lock().expect("a_out lock poisoned"),
        4 => B_OUT.lock().expect("b_out lock poisoned"),
        5 => C_OUT.lock().expect("c_out lock poisoned"),
        _ => unreachable!(),
    };

    // Cancel the initial destination before applying the revised request
    let old = platform(ORIGINAL[slot as usize]);
    let initial = reserve(old);
    let revision = INPUTS[slot as usize];
    drop(initial);
    READY.wait();
    let source = reserve(slot);
    let peer = platform(revision);
    assert_ne!(old, peer);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 1 || slot == 5 {
        drop(source);
        let _peer = reserve(peer);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
}

fn main() {
    thread::scope(|scope| {
        let a_in_job = scope.spawn(|| process(0));
        let b_in_job = scope.spawn(|| process(1));
        let c_in_job = scope.spawn(|| process(2));
        let a_out_job = scope.spawn(|| process(3));
        let b_out_job = scope.spawn(|| process(4));
        let c_out_job = scope.spawn(|| process(5));
        a_in_job.join().expect("a_in job failed");
        b_in_job.join().expect("b_in job failed");
        c_in_job.join().expect("c_in job failed");
        a_out_job.join().expect("a_out job failed");
        b_out_job.join().expect("b_out job failed");
        c_out_job.join().expect("c_out job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t platform(uint32_t service) {
    uint32_t line = service / 10;
    uint32_t outward = service % 10;
    if (line == 0 || line > 3 || outward > 1) abort();
    return line - 1 + 3 * outward;
}
*/
