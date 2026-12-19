//! Relay a water request to the last reachable bed after accounting for channel losses
//! Dependency path through fern -> herb -> corn -> pea -> bean -> leek -> fern
//! Release bean before following the dependency

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Barrier, Mutex};
use std::thread;

static FERN: Mutex<()> = Mutex::new(());
static HERB: Mutex<()> = Mutex::new(());
static CORN: Mutex<()> = Mutex::new(());
static PEA: Mutex<()> = Mutex::new(());
static BEAN: Mutex<()> = Mutex::new(());
static LEEK: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(6);
static BOARD: [AtomicU32; 6] = [const { AtomicU32::new(u32::MAX) }; 6];

unsafe extern "C" {
    safe fn last_bed(liters: u32) -> u32;
}

const EXPECTED: [u32; 6] = [1, 2, 3, 4, 5, 0];
const PUBLISHER: [u32; 6] = [1, 0, 3, 2, 5, 4];
const INPUTS: [u32; 6] = [8, 6, 18, 11, 2, 26];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => FERN.lock().expect("fern lock poisoned"),
        1 => HERB.lock().expect("herb lock poisoned"),
        2 => CORN.lock().expect("corn lock poisoned"),
        3 => PEA.lock().expect("pea lock poisoned"),
        4 => BEAN.lock().expect("bean lock poisoned"),
        5 => LEEK.lock().expect("leek lock poisoned"),
        _ => unreachable!(),
    };

    // Publish one route per slot before consuming another worker’s route
    let source = reserve(slot);
    BOARD[slot as usize].store(last_bed(INPUTS[slot as usize]), Ordering::SeqCst);
    READY.wait();
    let owner = PUBLISHER[slot as usize];
    let peer = BOARD[owner as usize].load(Ordering::SeqCst);
    assert_eq!(peer, EXPECTED[slot as usize]);

    if slot == 4 {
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
        let fern_job = scope.spawn(|| process(0));
        let herb_job = scope.spawn(|| process(1));
        let corn_job = scope.spawn(|| process(2));
        let pea_job = scope.spawn(|| process(3));
        let bean_job = scope.spawn(|| process(4));
        let leek_job = scope.spawn(|| process(5));
        fern_job.join().expect("fern job failed");
        herb_job.join().expect("herb job failed");
        corn_job.join().expect("corn job failed");
        pea_job.join().expect("pea job failed");
        bean_job.join().expect("bean job failed");
        leek_job.join().expect("leek job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t last_bed(uint32_t liters) {
    static const uint32_t losses[] = {2, 4, 1, 3, 8, 5};
    uint32_t bed = 0;
    for (uint32_t i = 0; i < 6; ++i) {
        if (liters < losses[i]) break;
        liters -= losses[i];
        bed = i;
    }
    return bed;
}
*/
