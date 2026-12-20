//! Rotate a square of four quilt pieces clockwise while preserving seam allowances
//! Release northwest before requesting the peer to break northwest -> northeast -> southeast -> southwest -> northwest
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static NORTHWEST: Mutex<()> = Mutex::new(());
static NORTHEAST: Mutex<()> = Mutex::new(());
static SOUTHEAST: Mutex<()> = Mutex::new(());
static SOUTHWEST: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn dispatch(position: u32, expected: u32);
}

static INPUTS: [u32; 4] = [0, 1, 3, 2];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => NORTHWEST.lock().expect("northwest lock poisoned"),
        1 => NORTHEAST.lock().expect("northeast lock poisoned"),
        2 => SOUTHEAST.lock().expect("southeast lock poisoned"),
        3 => SOUTHWEST.lock().expect("southwest lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let northwest_job = scope.spawn(|| {
            let previous = SOUTHWEST.lock().expect("southwest lock poisoned");
            let position = INPUTS[0];
            drop(previous);
            READY.wait();
            let source = NORTHWEST.lock().expect("northwest lock poisoned");
            drop(source);
            dispatch(position, 1);
        });
        let northeast_job = scope.spawn(|| {
            let previous = NORTHWEST.lock().expect("northwest lock poisoned");
            let position = INPUTS[1];
            drop(previous);
            READY.wait();
            let source = NORTHEAST.lock().expect("northeast lock poisoned");
            dispatch(position, 2);
            drop(source);
        });
        let southeast_job = scope.spawn(|| {
            let previous = NORTHEAST.lock().expect("northeast lock poisoned");
            let position = INPUTS[2];
            drop(previous);
            READY.wait();
            let source = SOUTHEAST.lock().expect("southeast lock poisoned");
            dispatch(position, 3);
            drop(source);
        });
        let southwest_job = scope.spawn(|| {
            let previous = SOUTHEAST.lock().expect("southeast lock poisoned");
            let position = INPUTS[3];
            drop(previous);
            READY.wait();
            let source = SOUTHWEST.lock().expect("southwest lock poisoned");
            dispatch(position, 0);
            drop(source);
        });
        northwest_job.join().expect("northwest job failed");
        northeast_job.join().expect("northeast job failed");
        southeast_job.join().expect("southeast job failed");
        southwest_job.join().expect("southwest job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t rotated_corner(uint32_t position) {
    uint32_t row = position >> 1;
    uint32_t col = position & 1;
    return col == 0 ? 1 - row : 2 + row;
}

void dispatch(uint32_t position, uint32_t expected) {
    uint32_t peer = rotated_corner(position);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
