//! A five-worker ring requires following four intermediate owners
//! Rust holds the initial guards while C selects the next request for each worker

use std::sync::{Barrier, Mutex};
use std::thread;

unsafe extern "C" {
    safe fn request_next(worker: i32);
}

static READY: Barrier = Barrier::new(5);
static LOCK_A: Mutex<()> = Mutex::new(());
static LOCK_B: Mutex<()> = Mutex::new(());
static LOCK_C: Mutex<()> = Mutex::new(());
static LOCK_D: Mutex<()> = Mutex::new(());
static LOCK_E: Mutex<()> = Mutex::new(());

// Each callback holds its new guards until the full request completes
#[unsafe(no_mangle)]
pub extern "C" fn request_b() {
    let _b = LOCK_B.lock().expect("b lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn request_c() {
    let _c = LOCK_C.lock().expect("c lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn request_d() {
    let _d = LOCK_D.lock().expect("d lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn request_e() {
    let _e = LOCK_E.lock().expect("e lock poisoned");
}

#[unsafe(no_mangle)]
pub extern "C" fn request_a() {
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
        let worker_3 = scope.spawn(|| {
            let _c = LOCK_C.lock().expect("c lock poisoned");
            READY.wait();
            request_next(3);
        });
        let worker_4 = scope.spawn(|| {
            let _d = LOCK_D.lock().expect("d lock poisoned");
            READY.wait();
            request_next(4);
        });
        let worker_5 = scope.spawn(|| {
            let _e = LOCK_E.lock().expect("e lock poisoned");
            READY.wait();
            request_next(5);
        });

        // Wait for native thread teardown before the host exits
        worker_1.join().expect("worker 1 failed");
        worker_2.join().expect("worker 2 failed");
        worker_3.join().expect("worker 3 failed");
        worker_4.join().expect("worker 4 failed");
        worker_5.join().expect("worker 5 failed");
    });
}

// C code
/*
#include <stdlib.h>

extern void request_b(void);
extern void request_c(void);
extern void request_d(void);
extern void request_e(void);
extern void request_a(void);

void request_next(int worker) {
    switch (worker) {
    case 1: request_b(); return;
    case 2: request_c(); return;
    case 3: request_d(); return;
    case 4: request_e(); return;
    case 5: request_a(); return;
    default: abort();
    }
}
*/
