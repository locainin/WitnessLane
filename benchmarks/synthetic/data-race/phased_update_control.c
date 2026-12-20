// The first access completes before the barrier releases the second thread

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint16_t slots[3];
extern void visit(uint16_t *base);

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
    visit(slots);
    meet();
    return NULL;
}

static void *local(void *unused) {
    (void)unused;
    meet();
    volatile uint16_t *slot = &slots[1];
    *slot = 24;
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_barrier_init(&phase, NULL, 2));
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    pthread_t reader;
    require_success(pthread_create(&reader, NULL, local, NULL));
    require_success(pthread_join(worker, NULL));
    require_success(pthread_join(reader, NULL));
    require_success(pthread_barrier_destroy(&phase));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u16) {
    // SAFETY: the first access completes before the barrier releases the second thread
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
    }
}
*/
