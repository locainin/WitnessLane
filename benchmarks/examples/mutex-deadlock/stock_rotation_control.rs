//! Use the oldest eligible lot first when moving stock between coolers
//! Release surplus before requesting the peer to break dairy -> surplus -> dairy

use std::sync::{Barrier, Mutex};
use std::thread;

static DAIRY: Mutex<()> = Mutex::new(());
static GREENS: Mutex<()> = Mutex::new(());
static FRUIT: Mutex<()> = Mutex::new(());
static SURPLUS: Mutex<()> = Mutex::new(());
static THERMOSTAT: Mutex<()> = Mutex::new(());
static READY: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn dispatch(available: u32, expected: u32);
}

static INPUTS: [u32; 4] = [14, 13, 11, 7];

#[unsafe(no_mangle)]
pub extern "C" fn request_peer(peer: u32) {
    // All callbacks must arrive before any can take a peer lock
    READY.wait();
    let _reservation = match peer {
        0 => DAIRY.lock().expect("dairy lock poisoned"),
        3 => SURPLUS.lock().expect("surplus lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let dairy_job = scope.spawn(|| {
            let source = DAIRY.lock().expect("dairy lock poisoned");
            let available = INPUTS[0];
            dispatch(available, 3);
            drop(source);
        });
        let greens_job = scope.spawn(|| {
            let source = GREENS.lock().expect("greens lock poisoned");
            let available = INPUTS[1];
            dispatch(available, 3);
            drop(source);
        });
        let fruit_job = scope.spawn(|| {
            let source = FRUIT.lock().expect("fruit lock poisoned");
            let available = INPUTS[2];
            dispatch(available, 3);
            drop(source);
        });
        let surplus_job = scope.spawn(|| {
            let source = SURPLUS.lock().expect("surplus lock poisoned");
            let thermostat_guard = THERMOSTAT.lock().expect("thermostat lock poisoned");
            let available = INPUTS[3];
            drop(source);
            dispatch(available, 0);
            drop(thermostat_guard);
        });
        dairy_job.join().expect("dairy job failed");
        greens_job.join().expect("greens job failed");
        fruit_job.join().expect("fruit job failed");
        surplus_job.join().expect("surplus job failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

extern void request_peer(uint32_t peer);

static uint32_t oldest_lot(uint32_t available) {
    static const uint32_t days_left[] = {2, 6, 3, 1};
    uint32_t lot = 4;
    for (uint32_t i = 0; i < 4; ++i) {
        if (!(available & (1u << i))) continue;
        if (lot == 4 || days_left[i] < days_left[lot]) lot = i;
    }
    if (lot == 4) abort();
    return lot;
}

void dispatch(uint32_t available, uint32_t expected) {
    uint32_t peer = oldest_lot(available);
    if (peer != expected) abort();
    request_peer(peer);
}
*/
