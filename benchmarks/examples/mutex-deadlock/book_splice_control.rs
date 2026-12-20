//! Resolve page references across chapters of unequal length before splicing
//! Release tables before requesting the peer to break tables -> appendix -> tables
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static INTRO: Mutex<()> = Mutex::new(());
static MAPS: Mutex<()> = Mutex::new(());
static TABLES: Mutex<()> = Mutex::new(());
static APPENDIX: Mutex<()> = Mutex::new(());
static BINDING: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn chapter(page: u32) -> u32;
}

static INPUTS: [u32; 4] = [8, 20, 38, 23];

fn request_peer(peer: u32) {
    let _reservation = match peer {
        1 => MAPS.lock().expect("maps lock poisoned"),
        2 => TABLES.lock().expect("tables lock poisoned"),
        3 => APPENDIX.lock().expect("appendix lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let intro_job = scope.spawn(|| {
            let previous = MAPS.lock().expect("maps lock poisoned");
            let page = INPUTS[0];
            drop(previous);
            READY.wait();
            let peer = chapter(page);
            let source = INTRO.lock().expect("intro lock poisoned");
            READY.wait();
            assert_eq!(peer, 1);
            request_peer(peer);
            drop(source);
        });
        let maps_job = scope.spawn(|| {
            let previous = TABLES.lock().expect("tables lock poisoned");
            let page = INPUTS[1];
            drop(previous);
            READY.wait();
            let peer = chapter(page);
            let binding_guard = BINDING.lock().expect("binding lock poisoned");
            let source = MAPS.lock().expect("maps lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
            drop(binding_guard);
        });
        let tables_job = scope.spawn(|| {
            let previous = APPENDIX.lock().expect("appendix lock poisoned");
            let page = INPUTS[2];
            drop(previous);
            READY.wait();
            let peer = chapter(page);
            let source = TABLES.lock().expect("tables lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 3);
            request_peer(peer);
        });
        let appendix_job = scope.spawn(|| {
            let previous = INTRO.lock().expect("intro lock poisoned");
            let page = INPUTS[3];
            drop(previous);
            READY.wait();
            let peer = chapter(page);
            let source = APPENDIX.lock().expect("appendix lock poisoned");
            READY.wait();
            assert_eq!(peer, 2);
            request_peer(peer);
            drop(source);
        });
        intro_job.join().expect("intro job failed");
        maps_job.join().expect("maps job failed");
        tables_job.join().expect("tables job failed");
        appendix_job.join().expect("appendix job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t chapter(uint32_t page) {
    static const uint32_t pages[] = {6, 12, 15, 7};
    for (uint32_t i = 0; i < 4; ++i) {
        if (page < pages[i]) return i;
        page -= pages[i];
    }
    abort();
}
*/
