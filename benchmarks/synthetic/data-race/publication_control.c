// Joining the publisher orders the read of its result
// The accesses are ordered or disjoint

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

int main(void) {
    pthread_t first;
    require_success(pthread_create(&first, NULL, foreign_worker, NULL));
    require_success(pthread_join(first, NULL));
    volatile uint32_t *slot = &slots[1];
    (void)*slot;
    return EXIT_SUCCESS;
}

// Rust code
/*
/// Performs the foreign write on the supplied array
///
/// # Safety
/// The caller supplies a live, aligned slot with exclusive or ordered access
#[unsafe(no_mangle)]
pub unsafe extern "C" fn peer_access(base: *mut u32) {
    // The accesses are ordered or disjoint
    unsafe { base.write_volatile(17) };
}
*/
