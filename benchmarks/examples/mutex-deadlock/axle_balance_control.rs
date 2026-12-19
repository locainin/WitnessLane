//! Check paired wheels against their partners on the same axle
//! Release front_right and rear_left before requesting the peer to break front_left -> front_right -> front_left and rear_left -> rear_right -> rear_left

use std::sync::{Barrier, Mutex};
use std::thread;

static FRONT_LEFT: Mutex<()> = Mutex::new(());
static FRONT_RIGHT: Mutex<()> = Mutex::new(());
static REAR_LEFT: Mutex<()> = Mutex::new(());
static REAR_RIGHT: Mutex<()> = Mutex::new(());
static FRONT_GAUGE: Mutex<()> = Mutex::new(());
static REAR_GAUGE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn partner_wheel(tag: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => FRONT_LEFT.lock().expect("front_left lock poisoned"),
        1 => FRONT_RIGHT.lock().expect("front_right lock poisoned"),
        2 => REAR_LEFT.lock().expect("rear_left lock poisoned"),
        3 => REAR_RIGHT.lock().expect("rear_right lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let front_left_job = scope.spawn(|| {
            let peer = partner_wheel(10);
            let front_gauge_guard = FRONT_GAUGE.lock().expect("front_gauge lock poisoned");
            let source = FRONT_LEFT.lock().expect("front_left lock poisoned");
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
            drop(front_gauge_guard);
        });
        let front_right_job = scope.spawn(|| {
            let peer = partner_wheel(11);
            let source = FRONT_RIGHT.lock().expect("front_right lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 0);
            request_peer(peer);
        });
        let rear_left_job = scope.spawn(|| {
            let peer = partner_wheel(20);
            let rear_gauge_guard = REAR_GAUGE.lock().expect("rear_gauge lock poisoned");
            let source = REAR_LEFT.lock().expect("rear_left lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 3);
            request_peer(peer);
            drop(rear_gauge_guard);
        });
        let rear_right_job = scope.spawn(|| {
            let peer = partner_wheel(21);
            let source = REAR_RIGHT.lock().expect("rear_right lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        front_left_job.join().expect("front_left job failed");
        front_right_job.join().expect("front_right job failed");
        rear_left_job.join().expect("rear_left job failed");
        rear_right_job.join().expect("rear_right job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t partner_wheel(uint32_t tag) {
    uint32_t axle = tag / 10;
    uint32_t side = tag % 10;
    if (axle < 1 || axle > 2 || side > 1) abort();
    return 2 * (axle - 1) + (1 - side);
}
*/
