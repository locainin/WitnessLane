//! Hand off panorama cameras as the panorama crosses the zero degree seam
//! Dependency path through east -> west -> south -> north -> east
//! Release south before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static EAST: Mutex<()> = Mutex::new(());
static NORTH: Mutex<()> = Mutex::new(());
static WEST: Mutex<()> = Mutex::new(());
static SOUTH: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn direction(degrees: u32) -> u32;
}

const EXPECTED: [u32; 4] = [2, 0, 3, 1];
const PREVIOUS: [u32; 4] = [2, 3, 0, 1];
const INPUTS: [u32; 4] = [150, 337, 250, 72];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => EAST.lock().expect("east lock poisoned"),
        1 => NORTH.lock().expect("north lock poisoned"),
        2 => WEST.lock().expect("west lock poisoned"),
        3 => SOUTH.lock().expect("south lock poisoned"),
        _ => unreachable!(),
    };

    // Start with the previous assignments and transfer ownership as a group
    let old = PREVIOUS[slot as usize];
    let previous_guard = reserve(old);
    let peer = direction(INPUTS[slot as usize]);
    READY.wait();
    drop(previous_guard);
    let source = reserve(slot);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot == 3 {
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

uint32_t direction(uint32_t degrees) {
    uint32_t angle = (degrees % 360 + 45) % 360;
    return angle / 90;
}
*/
