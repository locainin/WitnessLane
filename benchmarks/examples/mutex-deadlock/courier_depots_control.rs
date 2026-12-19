//! Assign pickups to the nearest depot using grid distance
//! Release market before requesting the peer to break square -> park -> market -> square
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static SQUARE: Mutex<()> = Mutex::new(());
static PARK: Mutex<()> = Mutex::new(());
static MARKET: Mutex<()> = Mutex::new(());
static DOCK: Mutex<()> = Mutex::new(());
static STATION: Mutex<()> = Mutex::new(());
static CASHBOX: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn nearest_depot(point: u32) -> u32;
}

static INPUTS: [u32; 5] = [0x0601, 0x0306, 0x0100, 0x0405, 0x0500];

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => SQUARE.lock().expect("square lock poisoned"),
        1 => PARK.lock().expect("park lock poisoned"),
        2 => MARKET.lock().expect("market lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let square_job = scope.spawn(|| {
            let point = INPUTS[0];
            READY.wait();
            let peer = nearest_depot(point);
            let source = SQUARE.lock().expect("square lock poisoned");
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let park_job = scope.spawn(|| {
            let point = INPUTS[1];
            READY.wait();
            let peer = nearest_depot(point);
            let source = PARK.lock().expect("park lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        let market_job = scope.spawn(|| {
            let point = INPUTS[2];
            READY.wait();
            let peer = nearest_depot(point);
            let source = MARKET.lock().expect("market lock poisoned");
            let cashbox_guard = CASHBOX.lock().expect("cashbox lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(cashbox_guard);
        });
        let dock_job = scope.spawn(|| {
            let previous = MARKET.lock().expect("market lock poisoned");
            let point = INPUTS[3];
            drop(previous);
            READY.wait();
            let peer = nearest_depot(point);
            let source = DOCK.lock().expect("dock lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        let station_job = scope.spawn(|| {
            let previous = PARK.lock().expect("park lock poisoned");
            let point = INPUTS[4];
            drop(previous);
            READY.wait();
            let peer = nearest_depot(point);
            let source = STATION.lock().expect("station lock poisoned");
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        square_job.join().expect("square job failed");
        park_job.join().expect("park job failed");
        market_job.join().expect("market job failed");
        dock_job.join().expect("dock job failed");
        station_job.join().expect("station job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t nearest_depot(uint32_t point) {
    static const int depots[5][2] = {{0, 0}, {6, 0}, {3, 5}, {8, 8}, {0, 9}};
    int x = (point >> 8) & 255, y = point & 255;
    int best = 512;
    uint32_t depot = 0;
    for (uint32_t i = 0; i < 5; ++i) {
        int distance = abs(x - depots[i][0]) + abs(y - depots[i][1]);
        if (distance < best) {
            best = distance;
            depot = i;
        }
    }
    return depot;
}
*/
