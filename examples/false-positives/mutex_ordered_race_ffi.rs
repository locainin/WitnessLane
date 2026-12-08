//! Orders Rust and C updates through one private pthread mutex
//! The Rust host holds the mutex before the C worker starts

use std::ptr;
use std::thread;

const WRITE_ROUNDS: u32 = 128;
static mut SHARED_VALUE: u32 = 0;

unsafe extern "C" {
    fn lb_control_lock();
    fn lb_control_unlock();
    fn lb_mutex_ordered(value: *mut u32);
}

fn main() {
    // SAFETY: the foreign unit owns one initialized private mutex
    unsafe { lb_control_lock() };
    let worker = thread::spawn(|| {
        // SAFETY: the foreign function takes the mutex before writing
        unsafe { lb_mutex_ordered(ptr::addr_of_mut!(SHARED_VALUE)) };
    });

    // The worker cannot enter its write phase until this lock is released
    for _ in 0..WRITE_ROUNDS {
        let value = ptr::addr_of_mut!(SHARED_VALUE);
        // SAFETY: the host owns the mutex throughout these accesses
        let current = unsafe { value.read_volatile() };
        unsafe { value.write_volatile(current + 1) };
    }
    // SAFETY: this thread still owns the mutex acquired above
    unsafe { lb_control_unlock() };
    worker.join().expect("C writer thread must finish");

    // SAFETY: the worker has completed its mutex-protected updates
    let observed = unsafe { ptr::addr_of!(SHARED_VALUE).read_volatile() };
    println!("ordered={observed}");
    if observed != 2 * WRITE_ROUNDS {
        std::process::exit(1);
    }
}

// C code
/*
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

enum { WRITE_ROUNDS = 128 };

static pthread_mutex_t shared_mutex = PTHREAD_MUTEX_INITIALIZER;

void lb_control_lock(void) {
    if (pthread_mutex_lock(&shared_mutex) != 0) abort();
}

void lb_control_unlock(void) {
    if (pthread_mutex_unlock(&shared_mutex) != 0) abort();
}

void lb_mutex_ordered(uint32_t *value) {
    // The Rust host holds this mutex until its own writes finish
    lb_control_lock();
    volatile uint32_t *slot = value;
    for (uint32_t round = 0; round < WRITE_ROUNDS; ++round) {
        *slot = *slot + 1U;
    }
    lb_control_unlock();
}
*/
