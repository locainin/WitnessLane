//! Follow the steepest downhill axis of each orchard plot to its drainage row
//! Dependency path through north -> west -> north
//! Release west before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static EAST: Mutex<()> = Mutex::new(());
static NORTH: Mutex<()> = Mutex::new(());
static WEST: Mutex<()> = Mutex::new(());
static SOUTH: Mutex<()> = Mutex::new(());
static DITCH: Mutex<()> = Mutex::new(());
static DRAIN: Mutex<()> = Mutex::new(());
static HOSE: Mutex<()> = Mutex::new(());
static PUMP: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn downhill(terrain: u32) -> u32;
}

const EXPECTED: [u32; 4] = [2, 2, 1, 1];
const INPUTS: [u32; 4] = [0x0108, 0x0207, 0x080f, 0x090c];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => EAST.lock().expect("east lock poisoned"),
        1 => NORTH.lock().expect("north lock poisoned"),
        2 => WEST.lock().expect("west lock poisoned"),
        3 => SOUTH.lock().expect("south lock poisoned"),
        4 => DITCH.lock().expect("ditch lock poisoned"),
        5 => DRAIN.lock().expect("drain lock poisoned"),
        6 => HOSE.lock().expect("hose lock poisoned"),
        7 => PUMP.lock().expect("pump lock poisoned"),
        _ => unreachable!(),
    };

    // Keep the private work area reserved across the peer request
    let area = slot + 4;
    let work = reserve(area);
    READY.wait();
    let source = reserve(slot);
    let peer = downhill(INPUTS[slot as usize]);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 2 {
        drop(source);
        let _peer = reserve(peer);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
    drop(work);
}

fn main() {
    thread::scope(|scope| {
        let east_job = scope.spawn(|| process(0));
        let north_job = scope.spawn(|| process(1));
        let west_job = scope.spawn(|| process(2));
        let south_job = scope.spawn(|| process(3));
        east_job.join().expect("east job failed");
        north_job.join().expect("north job failed");
        west_job.join().expect("west job failed");
        south_job.join().expect("south job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t downhill(uint32_t terrain) {
    int x = (int)((terrain >> 8) & 255) - 8;
    int y = (int)(terrain & 255) - 8;
    if (abs(x) >= abs(y)) return x >= 0 ? 0 : 2;
    return y >= 0 ? 1 : 3;
}
*/
