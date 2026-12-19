//! Compare the four leg scores and book a review with the best scoring team
//! Dependency path through amber -> cyan -> green -> amber
//! Reacquire descending pairs in increasing order

use std::sync::{Barrier, Mutex};
use std::thread;

static AMBER: Mutex<()> = Mutex::new(());
static BLUE: Mutex<()> = Mutex::new(());
static CYAN: Mutex<()> = Mutex::new(());
static GREEN: Mutex<()> = Mutex::new(());
static JUDGES: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(5);

unsafe extern "C" {
    safe fn winner(scores: u32) -> u32;
}

const EXPECTED: [u32; 5] = [2, 2, 3, 0, 1];
const INPUTS: [u32; 5] = [0x1911, 0x2a51, 0xf251, 0x1039, 0x11b3];

fn process(slot: u32) {
    let reserve = |id: u32| match id {
        0 => AMBER.lock().expect("amber lock poisoned"),
        1 => BLUE.lock().expect("blue lock poisoned"),
        2 => CYAN.lock().expect("cyan lock poisoned"),
        3 => GREEN.lock().expect("green lock poisoned"),
        4 => JUDGES.lock().expect("judges lock poisoned"),
        _ => unreachable!(),
    };

    // Inspect the pair in global order before starting the update
    let peer = winner(INPUTS[slot as usize]);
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
        let amber_job = scope.spawn(|| process(0));
        let blue_job = scope.spawn(|| process(1));
        let cyan_job = scope.spawn(|| process(2));
        let green_job = scope.spawn(|| process(3));
        let judges_job = scope.spawn(|| process(4));
        amber_job.join().expect("amber job failed");
        blue_job.join().expect("blue job failed");
        cyan_job.join().expect("cyan job failed");
        green_job.join().expect("green job failed");
        judges_job.join().expect("judges job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t winner(uint32_t scores) {
    uint32_t best = 0;
    for (uint32_t i = 1; i < 4; ++i) {
        if (((scores >> (4 * i)) & 15) > ((scores >> (4 * best)) & 15)) best = i;
    }
    return best;
}
*/
