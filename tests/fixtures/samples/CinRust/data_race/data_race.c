// Intentional undefined behavior: C and Rust write the same non-atomic object.
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_race_gate(void);
extern void mx_race_rust(volatile uint32_t *counter);
static volatile uint32_t completed;
static void *c_worker(void *unused) {
    (void)unused;
    mx_race_gate();
    for (uint32_t job = 0; job < 100000; ++job) ++completed;
    return NULL;
}
int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, c_worker, NULL) != 0) abort();
    mx_race_rust(&completed);
    if (pthread_join(worker, NULL) != 0) abort();
    printf("observed=%u; this value cannot diagnose a data race\n", (unsigned)completed);
}

/* RUST
use std::sync::Barrier;
static START: Barrier = Barrier::new(2);
/// Starts the two writers without ordering their later accesses.
// ABI: This unique symbol matches its C declaration.
#[unsafe(no_mangle)]
pub extern "C" fn mx_race_gate() {
    START.wait();
}
/// Writes through a C-owned pointer; the fixture violates its contract.
/// # Safety
/// counter must be live, aligned, writable, and free of concurrent accesses.
// ABI: Symbol and ABI match C; the caller deliberately violates the contract.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mx_race_rust(counter: *mut u32) {
    mx_race_gate();
    for _ in 0_u32..100_000 {
        // INTENTIONAL UB: C also writes this object. Volatile is not atomic.
        let previous = unsafe { counter.read_volatile() };
        // INTENTIONAL UB: the write has the same missing synchronization.
        unsafe { counter.write_volatile(previous.wrapping_add(1)); }
    }
}
END RUST */
