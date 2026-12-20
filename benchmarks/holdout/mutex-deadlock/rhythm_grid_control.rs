//! Match a note duration to the grid for its reduced denominator
//! Dependency path through whole -> halves -> whole
//! Dependency path through thirds -> quarters -> thirds
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static WHOLE: Mutex<()> = Mutex::new(());
static HALVES: Mutex<()> = Mutex::new(());
static THIRDS: Mutex<()> = Mutex::new(());
static QUARTERS: Mutex<()> = Mutex::new(());
static FIFTHS: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn grid(fraction: u32) -> u32;
}

const EXPECTED: [u32; 5] = [1, 0, 3, 2, 3];
const INPUTS: [u32; 5] = [0x0102, 0x0303, 0x0304, 0x0206, 0x0208];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => WHOLE.lock().expect("whole lock poisoned"),
        1 => HALVES.lock().expect("halves lock poisoned"),
        2 => THIRDS.lock().expect("thirds lock poisoned"),
        3 => QUARTERS.lock().expect("quarters lock poisoned"),
        4 => FIFTHS.lock().expect("fifths lock poisoned"),
        _ => unreachable!(),
    };

    // Inspect the pair in global order before starting the update
    let peer = grid(INPUTS[slot as usize]);
    let low = slot.min(peer);
    let high = slot.max(peer);
    let first = reserve(low);
    let second = reserve(high);
    assert_eq!(peer, EXPECTED[slot as usize]);
    drop(second);
    drop(first);
    READY.wait();
    let source = reserve(slot);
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
        let whole_job = scope.spawn(|| process(0));
        let halves_job = scope.spawn(|| process(1));
        let thirds_job = scope.spawn(|| process(2));
        let quarters_job = scope.spawn(|| process(3));
        let fifths_job = scope.spawn(|| process(4));
        whole_job.join().expect("whole job failed");
        halves_job.join().expect("halves job failed");
        thirds_job.join().expect("thirds job failed");
        quarters_job.join().expect("quarters job failed");
        fifths_job.join().expect("fifths job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t grid(uint32_t fraction) {
    uint32_t ticks = fraction >> 8;
    uint32_t beat = fraction & 255;
    if (beat == 0) abort();
    uint32_t divisor = beat;
    while (ticks != 0) {
        uint32_t remainder = divisor % ticks;
        divisor = ticks;
        ticks = remainder;
    }
    return beat / divisor - 1;
}
*/
