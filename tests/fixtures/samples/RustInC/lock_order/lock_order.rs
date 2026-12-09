// Demonstrates crossed lock requests between Rust and C
// Two workers hold different locks before requesting the other
// The recorded waits can support a deadlock explanation

//! Rust holds its lock while C holds another; crossed requests deadlock.
use std::sync::{Barrier, Mutex};
use std::thread;
static RUST_LOCK: Mutex<()> = Mutex::new(());
static OWNED: Barrier = Barrier::new(2);
// ABI: C manages its mutex internally and uses valid C-ABI callbacks.
unsafe extern "C" {
    safe fn mx_lock_c();
    safe fn mx_lock_worker(take_rust: extern "C" fn(), meet: extern "C" fn());
}
extern "C" fn take_rust() {
    let _guard = RUST_LOCK.lock().expect("Rust lock poisoned");
}
extern "C" fn meet() {
    OWNED.wait();
}
fn main() {
    let guard = RUST_LOCK.lock().expect("Rust lock poisoned");
    thread::scope(|scope| {
        scope.spawn(|| mx_lock_worker(take_rust, meet));
        meet();
        eprintln!("Rust main holds Rust lock; C worker holds C lock");
        mx_lock_c();
        drop(guard);
    });
}

/* C
#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>
static pthread_mutex_t c_lock;
static pthread_once_t initialized = PTHREAD_ONCE_INIT;
static void checked(int status) { if (status != 0) abort(); }
static void initialize(void) {
    pthread_mutexattr_t attributes;
    checked(pthread_mutexattr_init(&attributes));
    checked(pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL));
    checked(pthread_mutex_init(&c_lock, &attributes));
    checked(pthread_mutexattr_destroy(&attributes));
}
void mx_lock_c(void) {
    checked(pthread_once(&initialized, initialize));
    checked(pthread_mutex_lock(&c_lock));
    checked(pthread_mutex_unlock(&c_lock));
}
void mx_lock_worker(void (*take_rust)(void), void (*meet)(void)) {
    checked(pthread_once(&initialized, initialize));
    checked(pthread_mutex_lock(&c_lock));
    meet();
    take_rust();
    checked(pthread_mutex_unlock(&c_lock));
}
END C */
