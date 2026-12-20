//! The parent reads the callback result only after joining the writer

use std::thread;

unsafe extern "C" {
    fn write_payload();
    fn read_payload() -> u32;
    fn commit(slot: *mut u32);
}

/// # Safety
/// The worker owns the live payload until the callback publishes it
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fill(slot: *mut u32) {
    // SAFETY: the parent waits for publication before reading the payload
    unsafe {
        slot.write(40);
        commit(slot);
    }
}

fn main() {
    // SAFETY: the reader waits for the writer to finish
    let writer = thread::spawn(|| unsafe { write_payload() });
    writer.join().expect("writer failed");
    assert_eq!(unsafe { read_payload() }, 41);
}

// C code
/*
#include <stdint.h>

static uint32_t payload;
extern void fill(uint32_t *slot);

void commit(uint32_t *slot) {
    *slot += 1;
}

void write_payload(void) {
    fill(&payload);
}

uint32_t read_payload(void) {
    return payload;
}
*/
