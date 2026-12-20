//! Connect each audio source to the bus with the closest sample rate
//! Release radio before requesting the peer to break radio -> studio -> radio
//! Complete all equipment reservations before claiming the source slots

use std::sync::{Barrier, Mutex};
use std::thread;

static PHONE: Mutex<()> = Mutex::new(());
static RADIO: Mutex<()> = Mutex::new(());
static STUDIO: Mutex<()> = Mutex::new(());
static MONITOR: Mutex<()> = Mutex::new(());
static ARCHIVE: Mutex<()> = Mutex::new(());
static TAPE: Mutex<()> = Mutex::new(());
static MIXER: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn nearest_bus(rate: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => PHONE.lock().expect("phone lock poisoned"),
        1 => RADIO.lock().expect("radio lock poisoned"),
        2 => STUDIO.lock().expect("studio lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let phone_job = scope.spawn(|| {
            READY.wait();
            let source = PHONE.lock().expect("phone lock poisoned");
            let mixer_guard = MIXER.lock().expect("mixer lock poisoned");
            let peer = nearest_bus(47);
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(mixer_guard);
            drop(source);
        });
        let radio_job = scope.spawn(|| {
            READY.wait();
            let source = RADIO.lock().expect("radio lock poisoned");
            let peer = nearest_bus(48);
            READY.wait();
            drop(source);
            assert_eq!(peer, 2);
            request_peer(peer);
        });
        let studio_job = scope.spawn(|| {
            READY.wait();
            let source = STUDIO.lock().expect("studio lock poisoned");
            let peer = nearest_bus(43);
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let monitor_job = scope.spawn(|| {
            READY.wait();
            let source = MONITOR.lock().expect("monitor lock poisoned");
            let peer = nearest_bus(41);
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let archive_job = scope.spawn(|| {
            let tape_guard = TAPE.lock().expect("tape lock poisoned");
            READY.wait();
            let source = ARCHIVE.lock().expect("archive lock poisoned");
            let peer = nearest_bus(8);
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
            drop(tape_guard);
        });
        phone_job.join().expect("phone job failed");
        radio_job.join().expect("radio job failed");
        studio_job.join().expect("studio job failed");
        monitor_job.join().expect("monitor job failed");
        archive_job.join().expect("archive job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t nearest_bus(uint32_t rate) {
    static const uint32_t rates[] = {8, 44, 48, 96, 192};
    uint32_t best = 0, distance = UINT32_MAX;
    for (uint32_t i = 0; i < 5; ++i) {
        uint32_t diff = rates[i] > rate ? rates[i] - rate : rate - rates[i];
        if (diff < distance) {
            distance = diff;
            best = i;
        }
    }
    return best;
}
*/
