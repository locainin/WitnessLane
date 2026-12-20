// A relaxed flag carries a C release fence to a Rust acquire fence
// The payload is read only after the consumer observes publication

#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdlib.h>

static atomic_int ready;
static int message;
extern void consume(void);

static void *reader(void *unused) {
    (void)unused;
    while (!atomic_load_explicit(&ready, memory_order_relaxed)) sched_yield();
    consume();
    if (message != 19) abort();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, reader, NULL)) abort();
    message = 19;
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&ready, 1, memory_order_relaxed);
    if (pthread_join(worker, NULL)) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::atomic::{fence, Ordering};

#[unsafe(no_mangle)]
pub extern "C" fn consume() {
    fence(Ordering::Acquire);
}
*/
