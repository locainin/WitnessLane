//! Reassign a lift call after a passenger changes the destination floor
//! Dependency path through street -> mezzanine -> street
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static LOBBY: Mutex<()> = Mutex::new(());
static STREET: Mutex<()> = Mutex::new(());
static MEZZANINE: Mutex<()> = Mutex::new(());
static ROOF: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn nearest_lift(floor: u32) -> u32;
}

const EXPECTED: [u32; 4] = [3, 2, 1, 2];
const ORIGINAL: [u32; 4] = [0, 15, 8, 3];
const INPUTS: [u32; 4] = [15, 10, 4, 9];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => LOBBY.lock().expect("lobby lock poisoned"),
        1 => STREET.lock().expect("street lock poisoned"),
        2 => MEZZANINE.lock().expect("mezzanine lock poisoned"),
        3 => ROOF.lock().expect("roof lock poisoned"),
        _ => unreachable!(),
    };

    // Cancel the initial destination before applying the revised request
    let old = nearest_lift(ORIGINAL[slot as usize]);
    let initial = reserve(old);
    let revision = INPUTS[slot as usize];
    drop(initial);
    READY.wait();
    let source = reserve(slot);
    let peer = nearest_lift(revision);
    assert_ne!(old, peer);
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
        let lobby_job = scope.spawn(|| process(0));
        let street_job = scope.spawn(|| process(1));
        let mezzanine_job = scope.spawn(|| process(2));
        let roof_job = scope.spawn(|| process(3));
        lobby_job.join().expect("lobby job failed");
        street_job.join().expect("street job failed");
        mezzanine_job.join().expect("mezzanine job failed");
        roof_job.join().expect("roof job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t nearest_lift(uint32_t floor) {
    static const uint32_t cars[] = {0, 4, 9, 15};
    for (uint32_t i = 1; i < 4; ++i) {
        if (floor <= (cars[i - 1] + cars[i]) / 2) return i - 1;
    }
    return 3;
}
*/
