//! The acquiring reader observes the relaxed store after the release fence

use std::thread;

unsafe extern "C" {
    fn receive() -> u32;
    fn publish();
}

/// # Safety
/// The writer must publish the value before the reader calls this function
#[unsafe(no_mangle)]
pub unsafe extern "C" fn unpack(value: *mut u32) -> u32 {
    // SAFETY: the reader observed the publication flag and no further writes occur
    unsafe { value.read() }
}

fn main() {
    // SAFETY: a single reader waits for publication before calling unpack
    let reader = thread::spawn(|| unsafe { receive() });
    unsafe { publish() };
    assert_eq!(reader.join().expect("reader failed"), 63);
}

// C code
/*
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>

static uint32_t result;
static atomic_int ready;
extern uint32_t unpack(uint32_t *value);

uint32_t receive(void) {
    while (!atomic_load_explicit(&ready, memory_order_acquire)) sched_yield();
    return unpack(&result);
}

void publish(void) {
    result = 63;
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&ready, 1, memory_order_relaxed);
}
*/
