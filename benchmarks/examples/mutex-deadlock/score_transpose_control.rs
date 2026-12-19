//! Shift a melody by a whole tone and route notes to voice ranges
//! Release bass and soprano before requesting the peer to break bass -> tenor -> alto -> bass and soprano -> descant -> soprano
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static BASS: Mutex<()> = Mutex::new(());
static TENOR: Mutex<()> = Mutex::new(());
static ALTO: Mutex<()> = Mutex::new(());
static SOPRANO: Mutex<()> = Mutex::new(());
static DESCANT: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn target_voice(note: u32) -> u32;
}

static INPUTS: [u32; 5] = [47, 59, 42, 83, 71];

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => BASS.lock().expect("bass lock poisoned"),
        1 => TENOR.lock().expect("tenor lock poisoned"),
        2 => ALTO.lock().expect("alto lock poisoned"),
        3 => SOPRANO.lock().expect("soprano lock poisoned"),
        4 => DESCANT.lock().expect("descant lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let bass_job = scope.spawn(|| {
            let previous = TENOR.lock().expect("tenor lock poisoned");
            let note = INPUTS[0];
            drop(previous);
            READY.wait();
            let peer = target_voice(note);
            let source = BASS.lock().expect("bass lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 1);
            request_peer(peer);
        });
        let tenor_job = scope.spawn(|| {
            let note = INPUTS[1];
            READY.wait();
            let peer = target_voice(note);
            let source = TENOR.lock().expect("tenor lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        let alto_job = scope.spawn(|| {
            let previous = BASS.lock().expect("bass lock poisoned");
            let note = INPUTS[2];
            drop(previous);
            READY.wait();
            let peer = target_voice(note);
            let source = ALTO.lock().expect("alto lock poisoned");
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
        });
        let soprano_job = scope.spawn(|| {
            let previous = DESCANT.lock().expect("descant lock poisoned");
            let note = INPUTS[3];
            drop(previous);
            READY.wait();
            let peer = target_voice(note);
            let source = SOPRANO.lock().expect("soprano lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 4);
            request_peer(peer);
        });
        let descant_job = scope.spawn(|| {
            let previous = SOPRANO.lock().expect("soprano lock poisoned");
            let note = INPUTS[4];
            drop(previous);
            READY.wait();
            let peer = target_voice(note);
            let source = DESCANT.lock().expect("descant lock poisoned");
            READY.wait();
            assert_eq!(peer, 3);
            request_peer(peer);
            drop(source);
        });
        bass_job.join().expect("bass job failed");
        tenor_job.join().expect("tenor job failed");
        alto_job.join().expect("alto job failed");
        soprano_job.join().expect("soprano job failed");
        descant_job.join().expect("descant job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t target_voice(uint32_t note) {
    uint32_t pitch = note % 128 + 2;
    if (pitch < 36) return 0;
    return (pitch - 36) / 12;
}
*/
