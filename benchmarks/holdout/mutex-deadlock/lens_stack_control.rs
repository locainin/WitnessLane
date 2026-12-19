//! Preview the zoom range for each crop sensor before fitting its lens
//! Dependency path through wide -> normal -> portrait -> telephoto -> macro -> wide
//! Release portrait before following the dependency

use std::sync::{Barrier, Mutex};
use std::thread;

static WIDE: Mutex<()> = Mutex::new(());
static NORMAL: Mutex<()> = Mutex::new(());
static PORTRAIT: Mutex<()> = Mutex::new(());
static TELEPHOTO: Mutex<()> = Mutex::new(());
static MACRO: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn lens_range(setup: u32) -> u32;
}

const EXPECTED: [u32; 5] = [1, 2, 3, 4, 0];
const INPUTS: [u32; 5] = [0x1802, 0x3202, 0x6402, 0xc802, 0x1001];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => WIDE.lock().expect("wide lock poisoned"),
        1 => NORMAL.lock().expect("normal lock poisoned"),
        2 => PORTRAIT.lock().expect("portrait lock poisoned"),
        3 => TELEPHOTO.lock().expect("telephoto lock poisoned"),
        4 => MACRO.lock().expect("macro lock poisoned"),
        _ => unreachable!(),
    };

    // Inspect the pair in global order before starting the update
    let peer = lens_range(INPUTS[slot as usize]);
    let low = slot.min(peer);
    let high = slot.max(peer);
    let first = reserve(low);
    let second = reserve(high);
    assert_eq!(peer, EXPECTED[slot as usize]);
    drop(second);
    drop(first);
    READY.wait();
    let source = reserve(slot);
    READY.wait();

    if slot == 2 {
        drop(source);
        let _peer = reserve(peer);
    } else {
        let target = reserve(peer);
        drop(target);
        drop(source);
    }
}

fn main() {
    thread::scope(|scope| {
        let wide_job = scope.spawn(|| process(0));
        let normal_job = scope.spawn(|| process(1));
        let portrait_job = scope.spawn(|| process(2));
        let telephoto_job = scope.spawn(|| process(3));
        let macro_job = scope.spawn(|| process(4));
        wide_job.join().expect("wide job failed");
        normal_job.join().expect("normal job failed");
        portrait_job.join().expect("portrait job failed");
        telephoto_job.join().expect("telephoto job failed");
        macro_job.join().expect("macro job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t lens_range(uint32_t setup) {
    uint32_t equivalent = (setup >> 8) * (setup & 255);
    uint32_t band = 0;
    while (equivalent >= 32 && band < 4) {
        equivalent /= 2;
        ++band;
    }
    return band;
}
*/
