//! INTENTIONAL UB: electing a leader does not order its later write before the other reader

use std::sync::Barrier;
use std::thread;

static VOTE: Barrier = Barrier::new(2);

unsafe extern "C" {
    static mut DECISION: u8;
    safe fn result() -> u8;
}

fn vote() {
    let elected = VOTE.wait().is_leader();
    if elected {
        unsafe { (&raw mut DECISION).write_volatile(13) };
    }
    if !elected {
        let _ = result();
    }
    VOTE.wait();
}

fn main() {
    let peer = thread::spawn(vote);
    vote();
    peer.join().expect("peer failed");
}

// C code
/*
#include <stdint.h>

uint8_t DECISION;

uint8_t result(void) {
    return *(volatile uint8_t *)&DECISION;
}
*/
