//! Group completed display pieces by the number of full triangular rows
//! Dependency path through middle -> top -> spare -> middle
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static BASE: Mutex<()> = Mutex::new(());
static MIDDLE: Mutex<()> = Mutex::new(());
static TOP: Mutex<()> = Mutex::new(());
static SPARE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn rows(pieces: u32) -> u32;
}

const EXPECTED: [u32; 4] = [1, 2, 3, 1];
const BATCHES: [[u32; 3]; 4] = [[1, 1, 0], [1, 2, 2], [1, 2, 3], [0, 0, 1]];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => BASE.lock().expect("base lock poisoned"),
        1 => MIDDLE.lock().expect("middle lock poisoned"),
        2 => TOP.lock().expect("top lock poisoned"),
        3 => SPARE.lock().expect("spare lock poisoned"),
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
    let peer = rows(total);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot > peer {
        drop(source);
        let _peer = reserve(peer);
        let _source = reserve(slot);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
}

fn main() {
    thread::scope(|scope| {
        let base_job = scope.spawn(|| process(0));
        let middle_job = scope.spawn(|| process(1));
        let top_job = scope.spawn(|| process(2));
        let spare_job = scope.spawn(|| process(3));
        base_job.join().expect("base job failed");
        middle_job.join().expect("middle job failed");
        top_job.join().expect("top job failed");
        spare_job.join().expect("spare job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t rows(uint32_t pieces) {
    uint32_t rows = 0;
    while (pieces > rows) {
        ++rows;
        pieces -= rows;
    }
    return rows;
}
*/
