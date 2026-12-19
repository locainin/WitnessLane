//! Select the smallest square tray that fits the completed tile batch
//! Dependency path through single -> pair -> triple -> single
//! Release single before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static SINGLE: Mutex<()> = Mutex::new(());
static PAIR: Mutex<()> = Mutex::new(());
static TRIPLE: Mutex<()> = Mutex::new(());
static QUAD: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn tray(tiles: u32) -> u32;
}

const EXPECTED: [u32; 4] = [1, 2, 0, 1];
const BATCHES: [[u32; 3]; 4] = [[1, 1, 2], [3, 2, 3], [0, 1, 0], [1, 1, 1]];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => SINGLE.lock().expect("single lock poisoned"),
        1 => PAIR.lock().expect("pair lock poisoned"),
        2 => TRIPLE.lock().expect("triple lock poisoned"),
        3 => QUAD.lock().expect("quad lock poisoned"),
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
    let peer = tray(total);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 0 {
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
        let single_job = scope.spawn(|| process(0));
        let pair_job = scope.spawn(|| process(1));
        let triple_job = scope.spawn(|| process(2));
        let quad_job = scope.spawn(|| process(3));
        single_job.join().expect("single job failed");
        pair_job.join().expect("pair job failed");
        triple_job.join().expect("triple job failed");
        quad_job.join().expect("quad job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t tray(uint32_t tiles) {
    for (uint32_t side = 1; side <= 4; ++side) {
        if (side * side >= tiles) return side - 1;
    }
    abort();
}
*/
