//! Two independent exchanges transfer stock between north and south, and east and west
//! South and west release their source bins before requesting the destination

use std::sync::{Barrier, Mutex};
use std::thread;

static NORTH: Mutex<()> = Mutex::new(());
static SOUTH: Mutex<()> = Mutex::new(());
static EAST: Mutex<()> = Mutex::new(());
static WEST: Mutex<()> = Mutex::new(());
static RESERVED: Barrier = Barrier::new(4);

unsafe extern "C" {
    safe fn paired_bin(source: u32) -> u32;
}

fn receive(source: u32) {
    // The foreign routing table keeps both exchanges independent
    let _destination = match paired_bin(source) {
        0 => NORTH.lock().expect("north lock poisoned"),
        1 => SOUTH.lock().expect("south lock poisoned"),
        2 => EAST.lock().expect("east lock poisoned"),
        3 => WEST.lock().expect("west lock poisoned"),
        _ => unreachable!(),
    };
}

fn main() {
    thread::scope(|scope| {
        let north = scope.spawn(|| {
            let _source = NORTH.lock().expect("north lock poisoned");
            RESERVED.wait();
            receive(0);
        });
        let south = scope.spawn(|| {
            let source = SOUTH.lock().expect("south lock poisoned");
            RESERVED.wait();
            drop(source);
            receive(1);
        });
        let east = scope.spawn(|| {
            let _source = EAST.lock().expect("east lock poisoned");
            RESERVED.wait();
            receive(2);
        });
        let west = scope.spawn(|| {
            let source = WEST.lock().expect("west lock poisoned");
            RESERVED.wait();
            drop(source);
            receive(3);
        });
        north.join().expect("north transfer failed");
        south.join().expect("south transfer failed");
        east.join().expect("east transfer failed");
        west.join().expect("west transfer failed");
    });
}

// C code
/*
#include <stdint.h>
#include <stdlib.h>

uint32_t paired_bin(uint32_t source) {
    static const uint32_t peer[] = {1, 0, 3, 2};
    if (source >= 4) abort();
    return peer[source];
}
*/
