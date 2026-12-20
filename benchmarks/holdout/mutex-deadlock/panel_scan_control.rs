//! Read a serpentine panel address with the scan direction reversed on odd rows
//! Dependency path through upper_left -> upper_right -> lower_left -> lower_right -> upper_left
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static UPPER_LEFT: Mutex<()> = Mutex::new(());
static UPPER_RIGHT: Mutex<()> = Mutex::new(());
static LOWER_LEFT: Mutex<()> = Mutex::new(());
static LOWER_RIGHT: Mutex<()> = Mutex::new(());
static RED_BUFFER: Mutex<()> = Mutex::new(());
static BLUE_BUFFER: Mutex<()> = Mutex::new(());
static GREEN_BUFFER: Mutex<()> = Mutex::new(());
static WHITE_BUFFER: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn scan_slot(address: u32) -> u32;
}

const EXPECTED: [u32; 4] = [1, 2, 3, 0];
const INPUTS: [u32; 4] = [1, 3, 2, 0];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => UPPER_LEFT.lock().expect("upper_left lock poisoned"),
        1 => UPPER_RIGHT.lock().expect("upper_right lock poisoned"),
        2 => LOWER_LEFT.lock().expect("lower_left lock poisoned"),
        3 => LOWER_RIGHT.lock().expect("lower_right lock poisoned"),
        4 => RED_BUFFER.lock().expect("red_buffer lock poisoned"),
        5 => BLUE_BUFFER.lock().expect("blue_buffer lock poisoned"),
        6 => GREEN_BUFFER.lock().expect("green_buffer lock poisoned"),
        7 => WHITE_BUFFER.lock().expect("white_buffer lock poisoned"),
        _ => unreachable!(),
    };

    // Keep the private work area reserved across the peer request
    let area = slot + 4;
    let work = reserve(area);
    READY.wait();
    let source = reserve(slot);
    let peer = scan_slot(INPUTS[slot as usize]);
    assert_eq!(peer, EXPECTED[slot as usize]);
    READY.wait();

    if slot > peer {
        drop(source);
        let _peer = reserve(peer);
        let _source = reserve(slot);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
    drop(work);
}

fn main() {
    thread::scope(|scope| {
        let upper_left_job = scope.spawn(|| process(0));
        let upper_right_job = scope.spawn(|| process(1));
        let lower_left_job = scope.spawn(|| process(2));
        let lower_right_job = scope.spawn(|| process(3));
        upper_left_job.join().expect("upper_left job failed");
        upper_right_job.join().expect("upper_right job failed");
        lower_left_job.join().expect("lower_left job failed");
        lower_right_job.join().expect("lower_right job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t scan_slot(uint32_t address) {
    uint32_t row = address / 2;
    uint32_t column = address % 2;
    return 2 * row + (column ^ (row & 1));
}
*/
