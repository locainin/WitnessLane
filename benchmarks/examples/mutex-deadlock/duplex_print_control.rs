//! Route composite pages to the color unit and text to the black unit
//! Release black before requesting the peer to break black -> color -> black

use std::sync::{Barrier, Mutex};
use std::thread;

static BLACK: Mutex<()> = Mutex::new(());
static COLOR: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(2);

unsafe extern "C" {
    safe fn print_unit(inks: u32) -> u32;
}

fn request_peer(peer: u32) {
    let _reservation = match peer {
        0 => BLACK.lock().expect("black lock poisoned"),
        1 => COLOR.lock().expect("color lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let black_job = scope.spawn(|| {
            let peer = print_unit(0x0340);
            let source = BLACK.lock().expect("black lock poisoned");
            READY.wait();
            drop(source);
            assert_eq!(peer, 1);
            request_peer(peer);
        });
        let color_job = scope.spawn(|| {
            let peer = print_unit(0x0005);
            let source = COLOR.lock().expect("color lock poisoned");
            READY.wait();
            assert_eq!(peer, 0);
            request_peer(peer);
            drop(source);
        });
        black_job.join().expect("black job failed");
        color_job.join().expect("color job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t print_unit(uint32_t inks) {
    return (inks & 0xfff0u) != 0;
}
*/
