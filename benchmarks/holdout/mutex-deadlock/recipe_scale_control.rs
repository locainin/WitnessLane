//! Convert teaspoons and tablespoons into full quarter cups during a station change
//! Dependency path through spice -> flour -> spice
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static SPICE: Mutex<()> = Mutex::new(());
static SAUCE: Mutex<()> = Mutex::new(());
static FLOUR: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn cup_scoop(measure: u32) -> u32;
}

const EXPECTED: [u32; 3] = [2, 2, 0];
const PREVIOUS: [u32; 3] = [2, 0, 1];
const INPUTS: [u32; 3] = [0x0801, 0x0902, 0x0103];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => SPICE.lock().expect("spice lock poisoned"),
        1 => SAUCE.lock().expect("sauce lock poisoned"),
        2 => FLOUR.lock().expect("flour lock poisoned"),
        _ => unreachable!(),
    };

    // Start with the previous assignments and transfer ownership as a group
    let old = PREVIOUS[slot as usize];
    let previous_guard = reserve(old);
    let peer = cup_scoop(INPUTS[slot as usize]);
    READY.wait();
    drop(previous_guard);
    let source = reserve(slot);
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
        let spice_job = scope.spawn(|| process(0));
        let sauce_job = scope.spawn(|| process(1));
        let flour_job = scope.spawn(|| process(2));
        spice_job.join().expect("spice job failed");
        sauce_job.join().expect("sauce job failed");
        flour_job.join().expect("flour job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t cup_scoop(uint32_t measure) {
    uint32_t tablespoons = measure >> 8;
    uint32_t teaspoons = measure & 255;
    return (tablespoons * 3 + teaspoons) / 12;
}
*/
