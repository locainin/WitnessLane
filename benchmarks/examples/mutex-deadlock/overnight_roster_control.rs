//! Assign the next shift after a two hour delay, including midnight rollover
//! Release night before requesting the peer to break night -> morning -> night
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static NIGHT: Mutex<()> = Mutex::new(());
static MORNING: Mutex<()> = Mutex::new(());
static EVENING: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn delayed_shift(hour: u32) -> u32;
}

static INPUTS: [u32; 3] = [7, 23, 22];

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => NIGHT.lock().expect("night lock poisoned"),
        1 => MORNING.lock().expect("morning lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let night_job = scope.spawn(|| {
            let previous = MORNING.lock().expect("morning lock poisoned");
            let hour = INPUTS[0];
            drop(previous);
            READY.wait();
            let peer = delayed_shift(hour);
            let source = NIGHT.lock().expect("night lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 1);
            request_peer(peer);
        });
        let morning_job = scope.spawn(|| {
            let previous = NIGHT.lock().expect("night lock poisoned");
            let hour = INPUTS[1];
            drop(previous);
            READY.wait();
            let peer = delayed_shift(hour);
            let source = MORNING.lock().expect("morning lock poisoned");
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
        });
        let evening_job = scope.spawn(|| {
            let hour = INPUTS[2];
            READY.wait();
            let peer = delayed_shift(hour);
            let source = EVENING.lock().expect("evening lock poisoned");
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
        });
        night_job.join().expect("night job failed");
        morning_job.join().expect("morning job failed");
        evening_job.join().expect("evening job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t delayed_shift(uint32_t hour) {
    return ((hour % 24 + 2) % 24) / 8;
}
*/
