//! Send each catalog request to the archive handling its three letter format
//! Dependency path through text -> audio -> photo -> text
//! Reacquire descending pairs in increasing order

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Barrier, Mutex};
use std::thread;

static TEXT: Mutex<()> = Mutex::new(());
static AUDIO: Mutex<()> = Mutex::new(());
static PHOTO: Mutex<()> = Mutex::new(());
static VIDEO: Mutex<()> = Mutex::new(());
static INDEX: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);
static BOARD: [AtomicU32; 5] = [const { AtomicU32::new(u32::MAX) }; 5];

unsafe extern "C" {
    safe fn archive(extension: u32) -> u32;
}

const EXPECTED: [u32; 5] = [1, 2, 0, 0, 3];
const PUBLISHER: [u32; 5] = [2, 3, 4, 0, 1];
const INPUTS: [u32; 5] = [0x747874, 0x6d7034, 0x776176, 0x706e67, 0x637376];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => TEXT.lock().expect("text lock poisoned"),
        1 => AUDIO.lock().expect("audio lock poisoned"),
        2 => PHOTO.lock().expect("photo lock poisoned"),
        3 => VIDEO.lock().expect("video lock poisoned"),
        4 => INDEX.lock().expect("index lock poisoned"),
        _ => unreachable!(),
    };

    // Publish one route per slot before consuming another worker’s route
    let source = reserve(slot);
    BOARD[slot as usize].store(archive(INPUTS[slot as usize]), Ordering::SeqCst);
    READY.wait();
    let owner = PUBLISHER[slot as usize];
    let peer = BOARD[owner as usize].load(Ordering::SeqCst);
    assert_eq!(peer, EXPECTED[slot as usize]);

    if slot > peer {
        drop(source);
        let _peer = reserve(peer);
        let _source = reserve(slot);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
}

fn main() {
    thread::scope(|scope| {
        let text_job = scope.spawn(|| process(0));
        let audio_job = scope.spawn(|| process(1));
        let photo_job = scope.spawn(|| process(2));
        let video_job = scope.spawn(|| process(3));
        let index_job = scope.spawn(|| process(4));
        text_job.join().expect("text job failed");
        audio_job.join().expect("audio job failed");
        photo_job.join().expect("photo job failed");
        video_job.join().expect("video job failed");
        index_job.join().expect("index job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t archive(uint32_t extension) {
    switch (extension) {
        case 0x747874:
        case 0x637376: return 0;
        case 0x776176: return 1;
        case 0x706e67: return 2;
        case 0x6d7034: return 3;
        default: return 4;
    }
}
*/
