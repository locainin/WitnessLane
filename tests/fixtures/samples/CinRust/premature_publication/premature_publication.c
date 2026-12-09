// Rust announces readiness before C-owned payload initialization finishes.
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern void mx_publish_gate(void);
extern void mx_publish(void (*announce)(void), void (*initialize)(void));
static _Atomic uint32_t ready = 0, payload = 0;
static void announce(void) { atomic_store(&ready, 1); }
static void initialize(void) { atomic_store(&payload, 42); }
static void *rust_worker(void *unused) {
    (void)unused;
    mx_publish(announce, initialize);
    return NULL;
}
int main(void) {
    pthread_t producer;
    if (pthread_create(&producer, NULL, rust_worker, NULL) != 0) abort();
    mx_publish_gate();
    uint32_t published = atomic_load(&ready);
    uint32_t observed = atomic_load(&payload);
    mx_publish_gate();
    if (pthread_join(producer, NULL) != 0) abort();
    printf("ready=%u payload=%u expected_payload=42\n",
           (unsigned)published, (unsigned)observed);
    return published == 1 && observed == 42 ? EXIT_SUCCESS : EXIT_FAILURE;
}

/* RUST
use std::sync::Barrier;
static OBSERVED: Barrier = Barrier::new(2);
/// Places the reader between announcement and initialization.
// ABI: This unique symbol matches its C declaration.
#[unsafe(no_mangle)]
pub extern "C" fn mx_publish_gate() {
    OBSERVED.wait();
}
/// Deliberately publishes the ready flag before initializing the payload.
// ABI: Both function pointers have exactly the declared C ABI.
#[unsafe(no_mangle)]
pub extern "C" fn mx_publish(announce: extern "C" fn(), initialize: extern "C" fn()) {
    announce();
    mx_publish_gate();
    mx_publish_gate();
    initialize();
}
END RUST */
