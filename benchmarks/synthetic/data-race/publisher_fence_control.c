// The acquiring reader observes the relaxed store after the release fence

#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t result;
static atomic_int ready;
extern uint32_t unpack(uint32_t *value);

static void *reader(void *unused) {
    (void)unused;
    while (!atomic_load_explicit(&ready, memory_order_acquire)) sched_yield();
    if (unpack(&result) != 63) abort();
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, reader, NULL)) abort();
    result = 63;
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&ready, 1, memory_order_relaxed);
    if (pthread_join(worker, NULL)) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The writer must publish the value before the reader calls this function
#[unsafe(no_mangle)]
pub unsafe extern "C" fn unpack(value: *mut u32) -> u32 {
    // SAFETY: the reader observed the publication flag and no further writes occur
    unsafe { value.read() }
}
*/
