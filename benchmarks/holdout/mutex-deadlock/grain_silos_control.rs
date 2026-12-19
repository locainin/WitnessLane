//! Distribute the final partial hopper from each harvest among six grain silos
//! Dependency path through rye -> wheat -> rye
//! Dependency path through barley -> maize -> barley
//! Dependency path through oats -> millet -> oats
//! Release rye and maize and millet before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static RYE: Mutex<()> = Mutex::new(());
static WHEAT: Mutex<()> = Mutex::new(());
static BARLEY: Mutex<()> = Mutex::new(());
static MAIZE: Mutex<()> = Mutex::new(());
static OATS: Mutex<()> = Mutex::new(());
static MILLET: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(6);

unsafe extern "C" {
    safe fn silo(bags: u32) -> u32;
}

const EXPECTED: [u32; 6] = [1, 0, 3, 2, 5, 4];
const BATCHES: [[u32; 3]; 6] = [
    [5, 8, 1],
    [2, 3, 2],
    [6, 5, 5],
    [2, 3, 10],
    [7, 5, 6],
    [2, 3, 6],
];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => RYE.lock().expect("rye lock poisoned"),
        1 => WHEAT.lock().expect("wheat lock poisoned"),
        2 => BARLEY.lock().expect("barley lock poisoned"),
        3 => MAIZE.lock().expect("maize lock poisoned"),
        4 => OATS.lock().expect("oats lock poisoned"),
        5 => MILLET.lock().expect("millet lock poisoned"),
        _ => unreachable!(),
    };

    // Close each partial batch before reserving the accumulated output
    let mut total = 0;
    for amount in BATCHES[slot as usize] {
        let _batch = reserve(slot);
        total += amount;
        READY.wait();
    }
    let source = reserve(slot);
    let peer = silo(total);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 0 || slot == 3 || slot == 5 {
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
        let rye_job = scope.spawn(|| process(0));
        let wheat_job = scope.spawn(|| process(1));
        let barley_job = scope.spawn(|| process(2));
        let maize_job = scope.spawn(|| process(3));
        let oats_job = scope.spawn(|| process(4));
        let millet_job = scope.spawn(|| process(5));
        rye_job.join().expect("rye job failed");
        wheat_job.join().expect("wheat job failed");
        barley_job.join().expect("barley job failed");
        maize_job.join().expect("maize job failed");
        oats_job.join().expect("oats job failed");
        millet_job.join().expect("millet job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t silo(uint32_t bags) {
    const uint32_t capacity = 6;
    uint32_t remaining = bags % capacity;
    return remaining ? remaining - 1 : capacity - 1;
}
*/
