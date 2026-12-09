// Main holds C's lock; the worker holds Rust's lock; each needs the other.
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_lock_gate(void);
extern void mx_lock_rust(void);
extern void mx_lock_worker(void (*take_c)(void));
static pthread_mutex_t c_lock = PTHREAD_MUTEX_INITIALIZER;
static void checked(int status) { if (status != 0) abort(); }
static void take_c(void) {
    checked(pthread_mutex_lock(&c_lock));
    checked(pthread_mutex_unlock(&c_lock));
}
static void *worker(void *unused) {
    (void)unused;
    mx_lock_worker(take_c);
    return NULL;
}
int main(void) {
    pthread_t thread;
    checked(pthread_mutex_lock(&c_lock));
    checked(pthread_create(&thread, NULL, worker, NULL));
    mx_lock_gate();
    fputs("C main holds C lock; Rust worker holds Rust lock\n", stderr);
    mx_lock_rust();
    checked(pthread_mutex_unlock(&c_lock));
    checked(pthread_join(thread, NULL));
}

/* RUST
use std::sync::{Barrier, Mutex};
static RUST_LOCK: Mutex<()> = Mutex::new(());
static OWNED: Barrier = Barrier::new(2);
/// Waits until both languages own their first lock.
// ABI: This executable defines this C-ABI symbol exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn mx_lock_gate() {
    OWNED.wait();
}
/// Acquires Rust's mutex while the C caller still owns its mutex.
/// # Panics
/// Aborts if an earlier panic poisoned the Rust mutex.
// ABI: The exported signature matches the C declaration.
#[unsafe(no_mangle)]
pub extern "C" fn mx_lock_rust() {
    let _guard = RUST_LOCK.lock().expect("Rust lock poisoned");
}
/// Holds Rust's mutex across a callback that requests C's mutex.
/// # Panics
/// Aborts if an earlier panic poisoned the Rust mutex.
// ABI: take_c is a correctly typed C-ABI callback.
#[unsafe(no_mangle)]
pub extern "C" fn mx_lock_worker(take_c: extern "C" fn()) {
    let _guard = RUST_LOCK.lock().expect("Rust lock poisoned");
    mx_lock_gate();
    take_c();
}
END RUST */
