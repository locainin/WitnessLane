//! Clamp a missing west neighbor to the first tile when extending a map border
//! Release hill before requesting the peer to break coast -> hill -> coast

use std::sync::{Barrier, Mutex};
use std::thread;

static COAST: Mutex<()> = Mutex::new(());
static HILL: Mutex<()> = Mutex::new(());
static VALLEY: Mutex<()> = Mutex::new(());
static LAKE: Mutex<()> = Mutex::new(());
static PALETTE: Mutex<()> = Mutex::new(());
static LEGEND: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn west_tile(column: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => COAST.lock().expect("coast lock poisoned"),
        1 => HILL.lock().expect("hill lock poisoned"),
        2 => VALLEY.lock().expect("valley lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let coast_job = scope.spawn(|| {
            let source = COAST.lock().expect("coast lock poisoned");
            let palette_guard = PALETTE.lock().expect("palette lock poisoned");
            let peer = west_tile(2);
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(palette_guard);
            drop(source);
        });
        let hill_job = scope.spawn(|| {
            let source = HILL.lock().expect("hill lock poisoned");
            let peer = west_tile(0);
            READY.wait();
            drop(source);
            assert_eq!(peer, 0);
            request_peer(peer);
        });
        let valley_job = scope.spawn(|| {
            let source = VALLEY.lock().expect("valley lock poisoned");
            let peer = west_tile(2);
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let lake_job = scope.spawn(|| {
            let source = LAKE.lock().expect("lake lock poisoned");
            let legend_guard = LEGEND.lock().expect("legend lock poisoned");
            let peer = west_tile(3);
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(legend_guard);
            drop(source);
        });
        coast_job.join().expect("coast job failed");
        hill_job.join().expect("hill job failed");
        valley_job.join().expect("valley job failed");
        lake_job.join().expect("lake job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t west_tile(uint32_t column) {
    if (column == 0) return 0;
    return column - 1;
}
*/
