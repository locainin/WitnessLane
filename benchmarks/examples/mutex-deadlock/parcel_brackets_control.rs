//! Reweigh parcels while their original shipping categories remain reserved
//! Release crate before requesting the peer to break letter -> box -> packet -> crate -> letter
//! Complete all equipment reservations before claiming the source slots

use std::sync::{Barrier, Mutex};
use std::thread;

static LETTER: Mutex<()> = Mutex::new(());
static PACKET: Mutex<()> = Mutex::new(());
static BOX: Mutex<()> = Mutex::new(());
static CRATE: Mutex<()> = Mutex::new(());
static SCALE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn shipping_class(grams: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => LETTER.lock().expect("letter lock poisoned"),
        1 => PACKET.lock().expect("packet lock poisoned"),
        2 => BOX.lock().expect("box lock poisoned"),
        3 => CRATE.lock().expect("crate lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let letter_job = scope.spawn(|| {
            READY.wait();
            let source = LETTER.lock().expect("letter lock poisoned");
            let peer = shipping_class(1200);
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        let packet_job = scope.spawn(|| {
            READY.wait();
            let source = PACKET.lock().expect("packet lock poisoned");
            let peer = shipping_class(3050);
            READY.wait();
            assert_eq!(peer, 3);
            request_peer(peer);
            drop(source);
        });
        let box_job = scope.spawn(|| {
            READY.wait();
            let source = BOX.lock().expect("box lock poisoned");
            let peer = shipping_class(80);
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let crate_job = scope.spawn(|| {
            let scale_guard = SCALE.lock().expect("scale lock poisoned");
            READY.wait();
            let source = CRATE.lock().expect("crate lock poisoned");
            let peer = shipping_class(12);
            READY.wait();
            drop(source);
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(scale_guard);
        });
        letter_job.join().expect("letter job failed");
        packet_job.join().expect("packet job failed");
        box_job.join().expect("box job failed");
        crate_job.join().expect("crate job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t shipping_class(uint32_t grams) {
    static const uint32_t limit[] = {20, 250, 2000};
    uint32_t bracket = 0;
    while (bracket < 3 && grams > limit[bracket]) ++bracket;
    return bracket;
}
*/
