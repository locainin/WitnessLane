//! Each worker successfully acquires a second private lock before the cyclic request
//! Rust holds the initial guards while C selects the next request for each worker

use std::sync::{Barrier, Mutex};
use std::thread;

unsafe extern "C" {
    safe fn request_next(worker: i32);
}

static READY: Barrier = Barrier::new(2);
static LOCK_A: Mutex<()> = Mutex::new(());
static LOCK_B: Mutex<()> = Mutex::new(());
static LOCK_C: Mutex<()> = Mutex::new(());
static LOCK_D: Mutex<()> = Mutex::new(());

// Each callback holds its new guards until the full request completes
#[unsafe(no_mangle)]
pub extern "C" fn request_c_then_b() {
    let _c = LOCK_C.lock().expect("c lock poisoned");
    let _b = LOCK_B.lock().expect("b lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn request_d_then_a() {
    let _d = LOCK_D.lock().expect("d lock poisoned");
    let _a = LOCK_A.lock().expect("a lock poisoned");
}

fn main() {
    thread::scope(|scope| {
        let worker_1 = scope.spawn(|| {
            let _a = LOCK_A.lock().expect("a lock poisoned");
            READY.wait();
            request_next(1);
        });
        let worker_2 = scope.spawn(|| {
            let _b = LOCK_B.lock().expect("b lock poisoned");
            READY.wait();
            request_next(2);
        });

        // Wait for native thread teardown before the host exits
        worker_1.join().expect("worker 1 failed");
        worker_2.join().expect("worker 2 failed");
    });
}

// C code
/*
#include <stdlib.h>

extern void request_c_then_b(void);
extern void request_d_then_a(void);

void request_next(int worker) {
    switch (worker) {
    case 1: request_c_then_b(); return;
    case 2: request_d_then_a(); return;
    default: abort();
    }
}
*/
