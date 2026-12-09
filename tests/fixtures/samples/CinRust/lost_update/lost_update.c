// Both languages read zero before either stores: two jobs become one.
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_lost_gate(void);
extern void mx_lost_increment(uint32_t (*read)(void), void (*write)(uint32_t));
static _Atomic uint32_t completed = 0;
static uint32_t read_count(void) { return atomic_load(&completed); }
static void write_count(uint32_t value) { atomic_store(&completed, value); }
static void *rust_worker(void *unused) {
    (void)unused;
    mx_lost_increment(read_count, write_count);
    return NULL;
}
int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, rust_worker, NULL) != 0) abort();
    uint32_t previous = read_count();
    mx_lost_gate();
    write_count(previous + 1);
    if (pthread_join(worker, NULL) != 0) abort();
    uint32_t actual = read_count();
    printf("completed=%u expected=2\n", (unsigned)actual);
    return actual == 2 ? EXIT_SUCCESS : EXIT_FAILURE;
}

/* RUST
use std::sync::Barrier;
static SNAPSHOTS: Barrier = Barrier::new(2);
/// Forces both workers to finish reading before either writes.
// ABI: This symbol is defined exactly once in this executable.
#[unsafe(no_mangle)]
pub extern "C" fn mx_lost_gate() {
    SNAPSHOTS.wait();
}
/// Performs a deliberately nontransactional update through C callbacks.
// ABI: The C declaration uses the same ABI and callback signatures.
#[unsafe(no_mangle)]
pub extern "C" fn mx_lost_increment(
    read: extern "C" fn() -> u32,
    write: extern "C" fn(u32),
) {
    let previous = read();
    mx_lost_gate();
    write(previous.wrapping_add(1));
}
END RUST */
