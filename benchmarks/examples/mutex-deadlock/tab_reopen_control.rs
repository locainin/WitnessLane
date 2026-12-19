//! Reopen pinned tabs in the most recently active eligible pane
//! Release notes before requesting the peer to break code -> notes -> code
//! Finish reading the previous assignments before reserving the new ones

use std::sync::{Barrier, Mutex};
use std::thread;

static CODE: Mutex<()> = Mutex::new(());
static PREVIEW: Mutex<()> = Mutex::new(());
static NOTES: Mutex<()> = Mutex::new(());
static OUTLINE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn dispatch(pinned: u32, expected: u32);
}

static INPUTS: [u32; 4] = [6, 12, 9, 1];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => CODE.lock().expect("code lock poisoned"),
        2 => NOTES.lock().expect("notes lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let code_job = scope.spawn(|| {
            let pinned = INPUTS[0];
            READY.wait();
            let source = CODE.lock().expect("code lock poisoned");
            dispatch(pinned, 2);
            drop(source);
        });
        let preview_job = scope.spawn(|| {
            let previous = CODE.lock().expect("code lock poisoned");
            let pinned = INPUTS[1];
            drop(previous);
            READY.wait();
            let source = PREVIEW.lock().expect("preview lock poisoned");
            dispatch(pinned, 2);
            drop(source);
        });
        let notes_job = scope.spawn(|| {
            let pinned = INPUTS[2];
            READY.wait();
            let source = NOTES.lock().expect("notes lock poisoned");
            drop(source);
            dispatch(pinned, 0);
        });
        let outline_job = scope.spawn(|| {
            let previous = NOTES.lock().expect("notes lock poisoned");
            let pinned = INPUTS[3];
            drop(previous);
            READY.wait();
            let source = OUTLINE.lock().expect("outline lock poisoned");
            dispatch(pinned, 0);
            drop(source);
        });
        code_job.join().expect("code job failed");
        preview_job.join().expect("preview job failed");
        notes_job.join().expect("notes job failed");
        outline_job.join().expect("outline job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t recent_pane(uint32_t pinned) {
    static const uint32_t recent[] = {2, 0, 3, 1};
    for (uint32_t i = 0; i < 4; ++i) {
        if (pinned & (1u << recent[i])) return recent[i];
    }
    abort();
}

void dispatch(uint32_t pinned, uint32_t expected) {
    uint32_t peer = recent_pane(pinned);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
