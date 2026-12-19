//! Select a bicycle frame after subtracting the rider’s required clearance
//! Dependency path through small -> medium -> small
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static SMALL: Mutex<()> = Mutex::new(());
static MEDIUM: Mutex<()> = Mutex::new(());
static LARGE: Mutex<()> = Mutex::new(());
static SEAT: Mutex<()> = Mutex::new(());
static BRAKE: Mutex<()> = Mutex::new(());
static PEDAL: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn frame_size(fitting: u32) -> u32;
}

const EXPECTED: [u32; 3] = [1, 0, 0];
const INPUTS: [u32; 3] = [0x5004, 0x4502, 0x4907];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => SMALL.lock().expect("small lock poisoned"),
        1 => MEDIUM.lock().expect("medium lock poisoned"),
        2 => LARGE.lock().expect("large lock poisoned"),
        3 => SEAT.lock().expect("seat lock poisoned"),
        4 => BRAKE.lock().expect("brake lock poisoned"),
        5 => PEDAL.lock().expect("pedal lock poisoned"),
        _ => unreachable!(),
    };

    // Keep the private work area reserved across the peer request
    let area = slot + 3;
    let work = reserve(area);
    READY.wait();
    let source = reserve(slot);
    let peer = frame_size(INPUTS[slot as usize]);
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
    drop(work);
}

fn main() {
    thread::scope(|scope| {
        let small_job = scope.spawn(|| process(0));
        let medium_job = scope.spawn(|| process(1));
        let large_job = scope.spawn(|| process(2));
        small_job.join().expect("small job failed");
        medium_job.join().expect("medium job failed");
        large_job.join().expect("large job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t frame_size(uint32_t fitting) {
    uint32_t height = fitting >> 8;
    uint32_t margin = fitting & 255;
    if (margin >= height) abort();
    uint32_t inseam = height - margin;
    if (inseam < 72) return 0;
    return inseam < 82 ? 1 : 2;
}
*/
