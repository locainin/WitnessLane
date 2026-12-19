// INTENTIONAL UB: both threads access the same slot without ordering a write

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint64_t slots[3];
extern void visit(uint64_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static pthread_barrier_t phase;

static void meet(void) {
    int status = pthread_barrier_wait(&phase);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

void respond(uint64_t *slot) {
    (void)*(volatile uint64_t *)slot;
}

static void *foreign(void *unused) {
    (void)unused;
    meet();
    visit(slots);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&phase, NULL, 2));
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    meet();
    volatile uint64_t *slot = &slots[1];
    *slot = 24;
    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&phase));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn respond(slot: *mut u64);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u64) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}
*/
