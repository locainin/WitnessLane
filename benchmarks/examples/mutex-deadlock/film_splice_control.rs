//! Convert 24 fps edit points to a reel number on a 30 fps timeline
//! Release credits before requesting the peer to break chase -> credits -> finale -> bridge -> chase
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static OPENING: Mutex<()> = Mutex::new(());
static CHASE: Mutex<()> = Mutex::new(());
static BRIDGE: Mutex<()> = Mutex::new(());
static FINALE: Mutex<()> = Mutex::new(());
static CREDITS: Mutex<()> = Mutex::new(());
static PROJECTOR: Mutex<()> = Mutex::new(());
static SPLICER: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn dispatch(frame: u32, expected: u32);
}

static INPUTS: [u32; 5] = [180, 350, 90, 213, 302];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        1 => CHASE.lock().expect("chase lock poisoned"),
        2 => BRIDGE.lock().expect("bridge lock poisoned"),
        3 => FINALE.lock().expect("finale lock poisoned"),
        4 => CREDITS.lock().expect("credits lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let opening_job = scope.spawn(|| {
            let frame = INPUTS[0];
            READY.wait();
            let projector_guard = PROJECTOR.lock().expect("projector lock poisoned");
            let source = OPENING.lock().expect("opening lock poisoned");
            dispatch(frame, 2);
            drop(source);
            drop(projector_guard);
        });
        let chase_job = scope.spawn(|| {
            let previous = CREDITS.lock().expect("credits lock poisoned");
            let frame = INPUTS[1];
            drop(previous);
            READY.wait();
            let source = CHASE.lock().expect("chase lock poisoned");
            dispatch(frame, 4);
            drop(source);
        });
        let bridge_job = scope.spawn(|| {
            let frame = INPUTS[2];
            READY.wait();
            let source = BRIDGE.lock().expect("bridge lock poisoned");
            let splicer_guard = SPLICER.lock().expect("splicer lock poisoned");
            dispatch(frame, 1);
            drop(splicer_guard);
            drop(source);
        });
        let finale_job = scope.spawn(|| {
            let frame = INPUTS[3];
            READY.wait();
            let source = FINALE.lock().expect("finale lock poisoned");
            dispatch(frame, 2);
            drop(source);
        });
        let credits_job = scope.spawn(|| {
            let frame = INPUTS[4];
            READY.wait();
            let source = CREDITS.lock().expect("credits lock poisoned");
            drop(source);
            dispatch(frame, 3);
        });
        opening_job.join().expect("opening job failed");
        chase_job.join().expect("chase job failed");
        bridge_job.join().expect("bridge job failed");
        finale_job.join().expect("finale job failed");
        credits_job.join().expect("credits job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t output_reel(uint32_t frame) {
    uint64_t output = ((uint64_t)frame * 30 + 12) / 24;
    return (uint32_t)(output / 100);
}

void dispatch(uint32_t frame, uint32_t expected) {
    uint32_t peer = output_reel(frame);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
