//! Advance each slide to the next occupied station, skipping the empty fourth slot
//! Release view before requesting the peer to break load -> view -> eject -> load

use std::sync::{Barrier, Mutex};
use std::thread;

static LOAD: Mutex<()> = Mutex::new(());
static VIEW: Mutex<()> = Mutex::new(());
static EJECT: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn dispatch(slot: u32, expected: u32);
}

static INPUTS: [u32; 3] = [0, 1, 2];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => LOAD.lock().expect("load lock poisoned"),
        1 => VIEW.lock().expect("view lock poisoned"),
        2 => EJECT.lock().expect("eject lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let load_job = scope.spawn(|| {
            let source = LOAD.lock().expect("load lock poisoned");
            let slot = INPUTS[0];
            dispatch(slot, 1);
            drop(source);
        });
        let view_job = scope.spawn(|| {
            let source = VIEW.lock().expect("view lock poisoned");
            let slot = INPUTS[1];
            drop(source);
            dispatch(slot, 2);
        });
        let eject_job = scope.spawn(|| {
            let source = EJECT.lock().expect("eject lock poisoned");
            let slot = INPUTS[2];
            dispatch(slot, 0);
            drop(source);
        });
        load_job.join().expect("load job failed");
        view_job.join().expect("view job failed");
        eject_job.join().expect("eject job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t next_station(uint32_t slot) {
    const uint32_t occupied = 0x7;
    do {
        slot = (slot + 1) % 4;
    } while (!(occupied & (1u << slot)));
    return slot;
}

void dispatch(uint32_t slot, uint32_t expected) {
    uint32_t peer = next_station(slot);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
