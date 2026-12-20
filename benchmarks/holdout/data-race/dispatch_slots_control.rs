//! Atomic tickets divide the C manifest into three disjoint worker-owned slots

use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

static NEXT_TICKET: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" {
    static mut MANIFEST: [u32; 3];
    fn stamp(slot: *mut u32, number: u32);
}

fn dispatch() {
    let ticket = NEXT_TICKET.fetch_add(1, Ordering::Relaxed);
    assert!(ticket < 3);
    // SAFETY: each in-bounds ticket is unique, and the parent reads only after both joins
    unsafe { stamp((&raw mut MANIFEST).cast::<u32>().add(ticket), ticket as u32) };
}

fn main() {
    let first = thread::spawn(dispatch);
    let second = thread::spawn(dispatch);
    dispatch();
    first.join().expect("first dispatch failed");
    second.join().expect("second dispatch failed");
    // SAFETY: all writes to the manifest have finished
    let labels = unsafe { MANIFEST };
    assert_eq!(labels, [901, 902, 903]);
}

// C code
/*
#include <stdint.h>

uint32_t MANIFEST[3];

void stamp(uint32_t *slot, uint32_t number) {
    *slot = 901 + number;
}
*/
