// INTENTIONAL UB: both threads access the same slot without ordering a write

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[3];
extern void visit(uint32_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static pthread_barrier_t phase;

static void meet(void) {
    int status = pthread_barrier_wait(&phase);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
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
    volatile uint32_t *slot = &slots[1];
    *slot = *slot + 2;
    require_success(pthread_join(worker, NULL));
    require_success(pthread_barrier_destroy(&phase));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        let _ = slot.read_volatile();
    }
}
*/
