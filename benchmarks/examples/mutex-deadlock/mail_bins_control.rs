//! Sort returned letters using the first two digits of a five digit postal code
//! Release coast before requesting the peer to break local -> coast -> rural -> urban -> local

use std::sync::{Barrier, Mutex};
use std::thread;

static LOCAL: Mutex<()> = Mutex::new(());
static URBAN: Mutex<()> = Mutex::new(());
static RURAL: Mutex<()> = Mutex::new(());
static COAST: Mutex<()> = Mutex::new(());
static EXPORT: Mutex<()> = Mutex::new(());
static POSTAGE: Mutex<()> = Mutex::new(());
static CUSTOMS: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn district(postal: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => LOCAL.lock().expect("local lock poisoned"),
        1 => URBAN.lock().expect("urban lock poisoned"),
        2 => RURAL.lock().expect("rural lock poisoned"),
        3 => COAST.lock().expect("coast lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let local_job = scope.spawn(|| {
            let peer = district(70010);
            let source = LOCAL.lock().expect("local lock poisoned");
            let postage_guard = POSTAGE.lock().expect("postage lock poisoned");
            READY.wait();
            assert_eq!(peer, 3);
            request_peer(peer);
            drop(postage_guard);
            drop(source);
        });
        let urban_job = scope.spawn(|| {
            let peer = district(15263);
            let source = URBAN.lock().expect("urban lock poisoned");
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
        });
        let rural_job = scope.spawn(|| {
            let peer = district(30679);
            let source = RURAL.lock().expect("rural lock poisoned");
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let coast_job = scope.spawn(|| {
            let peer = district(52413);
            let source = COAST.lock().expect("coast lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 2);
            request_peer(peer);
        });
        let export_job = scope.spawn(|| {
            let peer = district(81817);
            let source = EXPORT.lock().expect("export lock poisoned");
            let customs_guard = CUSTOMS.lock().expect("customs lock poisoned");
            READY.wait();
            assert_eq!(peer, 3);
            request_peer(peer);
            drop(customs_guard);
            drop(source);
        });
        local_job.join().expect("local job failed");
        urban_job.join().expect("urban job failed");
        rural_job.join().expect("rural job failed");
        coast_job.join().expect("coast job failed");
        export_job.join().expect("export job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t district(uint32_t postal) {
    switch (postal / 1000) {
        case 15: return 0;
        case 30: return 1;
        case 52: return 2;
        case 70:
        case 81: return 3;
        default: return 4;
    }
}
*/
