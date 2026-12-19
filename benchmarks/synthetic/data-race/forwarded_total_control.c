// Both accesses use the same mutex

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint64_t slots[3];
extern void visit(uint64_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;

void respond(uint64_t *slot) {
    *slot = 35;
}

static void *foreign(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&gate));
    visit(slots);
    require_success(pthread_mutex_unlock(&gate));
    return NULL;
}

static void *local(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&gate));
    volatile uint64_t *slot = &slots[1];
    *slot = *slot + 2;
    require_success(pthread_mutex_unlock(&gate));
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    pthread_t reader;
    require_success(pthread_create(&reader, NULL, local, NULL));
    require_success(pthread_join(worker, NULL));
    require_success(pthread_join(reader, NULL));
    require_success(pthread_mutex_destroy(&gate));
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
    // SAFETY: both accesses use the same mutex
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}
*/
