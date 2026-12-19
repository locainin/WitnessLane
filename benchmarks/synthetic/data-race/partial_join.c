// Joining an unrelated writer leaves the second writer unordered
// INTENTIONAL UB: conflicting non-atomic accesses lack a happens-before edge

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[4];

extern void peer_access(uint32_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *foreign_worker(void *unused) {
    (void)unused;
    peer_access(&slots[1]);
    return NULL;
}

static void *other_worker(void *unused) {
    (void)unused;
    peer_access(&slots[0]);
    return NULL;
}

int main(void) {
    pthread_t first;
    pthread_t second;
    require_success(pthread_create(&first, NULL, other_worker, NULL));
    require_success(pthread_create(&second, NULL, foreign_worker, NULL));
    require_success(pthread_join(first, NULL));
    volatile uint32_t *slot = &slots[1];
    *slot = 29;
    require_success(pthread_join(second, NULL));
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
