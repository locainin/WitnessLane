//! Reseat a group of three after the open seats in each four seat row change
//! Dependency path through front -> center -> front
//! Dependency path through rear -> side -> loft -> rear
//! Release front and side before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static FRONT: Mutex<()> = Mutex::new(());
static CENTER: Mutex<()> = Mutex::new(());
static REAR: Mutex<()> = Mutex::new(());
static SIDE: Mutex<()> = Mutex::new(());
static LOFT: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn seating_block(seats: u32) -> u32;
}

const EXPECTED: [u32; 5] = [1, 0, 3, 4, 2];
const ORIGINAL: [u32; 5] = [0x0007, 0x0070, 0x0700, 0x7000, 0x70000];
const INPUTS: [u32; 5] = [0x0075, 0x000e, 0x7002, 0xe5555, 0x0700];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => FRONT.lock().expect("front lock poisoned"),
        1 => CENTER.lock().expect("center lock poisoned"),
        2 => REAR.lock().expect("rear lock poisoned"),
        3 => SIDE.lock().expect("side lock poisoned"),
        4 => LOFT.lock().expect("loft lock poisoned"),
        _ => unreachable!(),
    };

    // Cancel the initial destination before applying the revised request
    let old = seating_block(ORIGINAL[slot as usize]);
    let initial = reserve(old);
    let revision = INPUTS[slot as usize];
    drop(initial);
    READY.wait();
    let source = reserve(slot);
    let peer = seating_block(revision);
    assert_ne!(old, peer);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 0 || slot == 3 {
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
        let front_job = scope.spawn(|| process(0));
        let center_job = scope.spawn(|| process(1));
        let rear_job = scope.spawn(|| process(2));
        let side_job = scope.spawn(|| process(3));
        let loft_job = scope.spawn(|| process(4));
        front_job.join().expect("front job failed");
        center_job.join().expect("center job failed");
        rear_job.join().expect("rear job failed");
        side_job.join().expect("side job failed");
        loft_job.join().expect("loft job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t seating_block(uint32_t seats) {
    for (uint32_t row = 0; row < 5; ++row) {
        uint32_t open = seats & 15;
        if ((open & 7) == 7 || (open & 14) == 14) return row;
        seats >>= 4;
    }
    abort();
}
*/
