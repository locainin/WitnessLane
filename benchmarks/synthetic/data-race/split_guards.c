// Unrelated mutexes protect the same slot
// INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[4];
static pthread_mutex_t primary = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t secondary = PTHREAD_MUTEX_INITIALIZER;

extern void peer_access(uint32_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *foreign_worker(void *unused) {
    (void)unused;
    require_success(pthread_mutex_lock(&secondary));
    peer_access(&slots[1]);
    require_success(pthread_mutex_unlock(&secondary));
    return NULL;
}

int main(void) {
    pthread_t first;
    require_success(pthread_create(&first, NULL, foreign_worker, NULL));
    require_success(pthread_mutex_lock(&primary));
    volatile uint32_t *slot = &slots[1];
    *slot = 29;
    require_success(pthread_mutex_unlock(&primary));
    require_success(pthread_join(first, NULL));
    require_success(pthread_mutex_destroy(&primary));
    require_success(pthread_mutex_destroy(&secondary));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Performs the foreign write on the supplied array
///
/// # Safety
/// The caller supplies a live, aligned slot with deliberately unsynchronized access
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peer_access(base: *mut u32) {
    // INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge
    unsafe { base.write_volatile(17) };
}
*/
