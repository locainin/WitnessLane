// A release fence precedes the only store the acquiring reader can observe

#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t payload;
static atomic_int ready;
extern void fill(uint32_t *slot);

void commit(void) {
    // C11 7.17.4 paragraph 3 orders the Rust write before the acquiring reader
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&ready, 1, memory_order_relaxed);
}

static void *writer(void *unused) {
    (void)unused;
    fill(&payload);
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, writer, NULL) != 0) abort();
    while (!atomic_load_explicit(&ready, memory_order_acquire)) sched_yield();
    if (payload != 41) abort();
    if (pthread_join(worker, NULL) != 0) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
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
*/
