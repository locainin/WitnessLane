//! Merge corrections into the dominant channel of each RGB sample
//! Release blue before requesting the peer to break red -> blue -> green -> red

use std::sync::{Barrier, Mutex};
use std::thread;

static RED: Mutex<()> = Mutex::new(());
static GREEN: Mutex<()> = Mutex::new(());
static BLUE: Mutex<()> = Mutex::new(());
static MASK: Mutex<()> = Mutex::new(());
static GAMMA: Mutex<()> = Mutex::new(());
static CURVE: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(3);

unsafe extern "C" {
    safe fn dispatch(pixel: u32, expected: u32);
}

static INPUTS: [u32; 3] = [0x204090, 0xa03020, 0x42c408];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => RED.lock().expect("red lock poisoned"),
        1 => GREEN.lock().expect("green lock poisoned"),
        2 => BLUE.lock().expect("blue lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let red_job = scope.spawn(|| {
            let source = RED.lock().expect("red lock poisoned");
            let mask_guard = MASK.lock().expect("mask lock poisoned");
            let pixel = INPUTS[0];
            dispatch(pixel, 2);
            drop(mask_guard);
            drop(source);
        });
        let green_job = scope.spawn(|| {
            let source = GREEN.lock().expect("green lock poisoned");
            let gamma_guard = GAMMA.lock().expect("gamma lock poisoned");
            let pixel = INPUTS[1];
            dispatch(pixel, 0);
            drop(gamma_guard);
            drop(source);
        });
        let blue_job = scope.spawn(|| {
            let source = BLUE.lock().expect("blue lock poisoned");
            let curve_guard = CURVE.lock().expect("curve lock poisoned");
            let pixel = INPUTS[2];
            drop(source);
            dispatch(pixel, 1);
            drop(curve_guard);
        });
        red_job.join().expect("red job failed");
        green_job.join().expect("green job failed");
        blue_job.join().expect("blue job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t dominant_channel(uint32_t pixel) {
    uint32_t red = pixel >> 16;
    uint32_t green = (pixel >> 8) & 255;
    uint32_t blue = pixel & 255;
    if (red >= green && red >= blue) return 0;
    return green >= blue ? 1 : 2;
}

void dispatch(uint32_t pixel, uint32_t expected) {
    uint32_t peer = dominant_channel(pixel);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
