//! A release fence precedes the only store the acquiring reader can observe

use std::thread;

unsafe extern "C" {
    fn write_payload();
    fn read_payload() -> u32;
    fn commit();
}

/// # Safety
/// The worker owns the live payload until the callback publishes it
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fill(slot: *mut u32) {
    // SAFETY: the parent waits for publication before reading the payload
    unsafe {
        slot.write(41);
        commit();
    }
}

fn main() {
    // SAFETY: the reader waits for the publication flag before loading the payload
    let writer = thread::spawn(|| unsafe { write_payload() });
    let result = unsafe { read_payload() };
    writer.join().expect("writer failed");
    assert_eq!(result, 41);
}

// C code
/*
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>

static uint32_t payload;
static atomic_int ready;
extern void fill(uint32_t *slot);

void commit(void) {
    // C11 7.17.4 paragraph 3 orders the Rust write before the acquiring reader
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&ready, 1, memory_order_relaxed);
}

void write_payload(void) {
    fill(&payload);
}

uint32_t read_payload(void) {
    while (!atomic_load_explicit(&ready, memory_order_acquire)) sched_yield();
    return payload;
}
*/
