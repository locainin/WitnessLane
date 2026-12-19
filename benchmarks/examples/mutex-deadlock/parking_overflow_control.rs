//! Move group bookings to the smallest garage with enough free spaces
//! Release tower before requesting the peer to break annex -> court -> lot -> deck -> tower -> annex

use std::sync::{Barrier, Mutex};
use std::thread;

static ANNEX: Mutex<()> = Mutex::new(());
static COURT: Mutex<()> = Mutex::new(());
static LOT: Mutex<()> = Mutex::new(());
static DECK: Mutex<()> = Mutex::new(());
static TOWER: Mutex<()> = Mutex::new(());
static TICKETS: Mutex<()> = Mutex::new(());
static RAMP: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn dispatch(cars: u32, expected: u32);
}

static INPUTS: [u32; 5] = [3, 6, 8, 10, 2];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => ANNEX.lock().expect("annex lock poisoned"),
        1 => COURT.lock().expect("court lock poisoned"),
        2 => LOT.lock().expect("lot lock poisoned"),
        3 => DECK.lock().expect("deck lock poisoned"),
        4 => TOWER.lock().expect("tower lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let annex_job = scope.spawn(|| {
            let source = ANNEX.lock().expect("annex lock poisoned");
            let cars = INPUTS[0];
            dispatch(cars, 1);
            drop(source);
        });
        let court_job = scope.spawn(|| {
            let source = COURT.lock().expect("court lock poisoned");
            let cars = INPUTS[1];
            dispatch(cars, 2);
            drop(source);
        });
        let lot_job = scope.spawn(|| {
            let tickets_guard = TICKETS.lock().expect("tickets lock poisoned");
            let source = LOT.lock().expect("lot lock poisoned");
            let cars = INPUTS[2];
            dispatch(cars, 3);
            drop(source);
            drop(tickets_guard);
        });
        let deck_job = scope.spawn(|| {
            let source = DECK.lock().expect("deck lock poisoned");
            let cars = INPUTS[3];
            dispatch(cars, 4);
            drop(source);
        });
        let tower_job = scope.spawn(|| {
            let source = TOWER.lock().expect("tower lock poisoned");
            let ramp_guard = RAMP.lock().expect("ramp lock poisoned");
            let cars = INPUTS[4];
            drop(source);
            dispatch(cars, 0);
            drop(ramp_guard);
        });
        annex_job.join().expect("annex job failed");
        court_job.join().expect("court job failed");
        lot_job.join().expect("lot job failed");
        deck_job.join().expect("deck job failed");
        tower_job.join().expect("tower job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t garage(uint32_t cars) {
    static const uint32_t spaces[] = {2, 4, 7, 8, 12};
    for (uint32_t i = 0; i < 5; ++i) {
        if (spaces[i] >= cars) return i;
    }
    abort();
}

void dispatch(uint32_t cars, uint32_t expected) {
    uint32_t peer = garage(cars);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
