// Both accesses use the same mutex

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[3];
extern void visit(uint32_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;

static void *foreign(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&gate));
    visit(slots);
    require_success(pthread_mutex_unlock(&gate));
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    require_success(pthread_mutex_lock(&gate));
    volatile uint32_t *slot = &slots[1];
    *slot = *slot + 2;
    require_success(pthread_mutex_unlock(&gate));
    require_success(pthread_join(worker, NULL));
    require_success(pthread_mutex_destroy(&gate));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // SAFETY: both accesses use the same mutex
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
    }
}
*/
