//! Route blended samples by a weighted grade from two assays
//! Release low before requesting the peer to break low -> high -> medium -> low
//! Complete all equipment reservations before claiming the source slots

use std::sync::{Barrier, Mutex};
use std::thread;

static WASTE: Mutex<()> = Mutex::new(());
static LOW: Mutex<()> = Mutex::new(());
static MEDIUM: Mutex<()> = Mutex::new(());
static HIGH: Mutex<()> = Mutex::new(());
static HOPPER: Mutex<()> = Mutex::new(());
static MILL: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn dispatch(sample: u32, expected: u32);
}

static INPUTS: [u32; 4] = [0x0202, 0x0303, 0x0102, 0x0301];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        1 => LOW.lock().expect("low lock poisoned"),
        2 => MEDIUM.lock().expect("medium lock poisoned"),
        3 => HIGH.lock().expect("high lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let waste_job = scope.spawn(|| {
            let hopper_guard = HOPPER.lock().expect("hopper lock poisoned");
            READY.wait();
            let source = WASTE.lock().expect("waste lock poisoned");
            let sample = INPUTS[0];
            dispatch(sample, 2);
            drop(source);
            drop(hopper_guard);
        });
        let low_job = scope.spawn(|| {
            READY.wait();
            let source = LOW.lock().expect("low lock poisoned");
            let sample = INPUTS[1];
            drop(source);
            dispatch(sample, 3);
        });
        let medium_job = scope.spawn(|| {
            READY.wait();
            let source = MEDIUM.lock().expect("medium lock poisoned");
            let sample = INPUTS[2];
            dispatch(sample, 1);
            drop(source);
        });
        let high_job = scope.spawn(|| {
            let mill_guard = MILL.lock().expect("mill lock poisoned");
            READY.wait();
            let source = HIGH.lock().expect("high lock poisoned");
            let sample = INPUTS[3];
            dispatch(sample, 2);
            drop(source);
            drop(mill_guard);
        });
        waste_job.join().expect("waste job failed");
        low_job.join().expect("low job failed");
        medium_job.join().expect("medium job failed");
        high_job.join().expect("high job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t blend_grade(uint32_t sample) {
    uint32_t primary = sample >> 8;
    uint32_t secondary = sample & 255;
    return (2 * primary + secondary) / 3;
}

void dispatch(uint32_t sample, uint32_t expected) {
    uint32_t peer = blend_grade(sample);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
