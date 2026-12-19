//! Hand letters to the counter that can fit the required number of stamps
//! Dependency path through single -> pair -> single
//! Release pair before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static SINGLE: Mutex<()> = Mutex::new(());
static PAIR: Mutex<()> = Mutex::new(());
static STRIP: Mutex<()> = Mutex::new(());
static BLOCK: Mutex<()> = Mutex::new(());
static SHEET: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn counter(cents: u32) -> u32;
}

const EXPECTED: [u32; 5] = [1, 0, 1, 2, 3];
const PREVIOUS: [u32; 5] = [1, 0, 3, 4, 2];
const INPUTS: [u32; 5] = [11, 5, 15, 16, 17];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => SINGLE.lock().expect("single lock poisoned"),
        1 => PAIR.lock().expect("pair lock poisoned"),
        2 => STRIP.lock().expect("strip lock poisoned"),
        3 => BLOCK.lock().expect("block lock poisoned"),
        4 => SHEET.lock().expect("sheet lock poisoned"),
        _ => unreachable!(),
    };

    // Start with the previous assignments and transfer ownership as a group
    let old = PREVIOUS[slot as usize];
    let previous_guard = reserve(old);
    let peer = counter(INPUTS[slot as usize]);
    READY.wait();
    drop(previous_guard);
    let source = reserve(slot);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 1 {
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
        let strip_job = scope.spawn(|| process(2));
        let block_job = scope.spawn(|| process(3));
        let sheet_job = scope.spawn(|| process(4));
        single_job.join().expect("single job failed");
        pair_job.join().expect("pair job failed");
        strip_job.join().expect("strip job failed");
        block_job.join().expect("block job failed");
        sheet_job.join().expect("sheet job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t counter(uint32_t cents) {
    static const uint32_t values[] = {10, 5, 1};
    uint32_t count = 0;
    for (uint32_t i = 0; i < 3; ++i) {
        count += cents / values[i];
        cents %= values[i];
    }
    if (count == 0 || count > 5) abort();
    return count - 1;
}
*/
