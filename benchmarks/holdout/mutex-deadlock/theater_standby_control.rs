//! Relay a list of open sections to the next usher and select its first opening
//! Dependency path through pit -> circle -> stalls -> pit
//! Dependency path through gallery -> balcony -> gallery
//! Release circle and balcony before following the dependency

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Barrier, Mutex};
use std::thread;

static PIT: Mutex<()> = Mutex::new(());
static STALLS: Mutex<()> = Mutex::new(());
static CIRCLE: Mutex<()> = Mutex::new(());
static GALLERY: Mutex<()> = Mutex::new(());
static BALCONY: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);
static BOARD: [AtomicU32; 5] = [const { AtomicU32::new(u32::MAX) }; 5];

unsafe extern "C" {
    safe fn open_section(sections: u32) -> u32;
}

const EXPECTED: [u32; 5] = [2, 0, 1, 4, 3];
const PUBLISHER: [u32; 5] = [1, 2, 3, 4, 0];
const INPUTS: [u32; 5] = [24, 12, 17, 10, 16];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => PIT.lock().expect("pit lock poisoned"),
        1 => STALLS.lock().expect("stalls lock poisoned"),
        2 => CIRCLE.lock().expect("circle lock poisoned"),
        3 => GALLERY.lock().expect("gallery lock poisoned"),
        4 => BALCONY.lock().expect("balcony lock poisoned"),
        _ => unreachable!(),
    };

    // Publish one route per slot before consuming another worker’s route
    let source = reserve(slot);
    BOARD[slot as usize].store(open_section(INPUTS[slot as usize]), Ordering::SeqCst);
    READY.wait();
    let owner = PUBLISHER[slot as usize];
    let peer = BOARD[owner as usize].load(Ordering::SeqCst);
    assert_eq!(peer, EXPECTED[slot as usize]);

    if slot == 2 || slot == 4 {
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
        let pit_job = scope.spawn(|| process(0));
        let stalls_job = scope.spawn(|| process(1));
        let circle_job = scope.spawn(|| process(2));
        let gallery_job = scope.spawn(|| process(3));
        let balcony_job = scope.spawn(|| process(4));
        pit_job.join().expect("pit job failed");
        stalls_job.join().expect("stalls job failed");
        circle_job.join().expect("circle job failed");
        gallery_job.join().expect("gallery job failed");
        balcony_job.join().expect("balcony job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t open_section(uint32_t sections) {
    if (!sections) abort();
    uint32_t seat = 0;
    while (!(sections & 1)) {
        ++seat;
        sections >>= 1;
    }
    return seat;
}
*/
