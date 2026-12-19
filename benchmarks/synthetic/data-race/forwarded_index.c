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

void respond(uint32_t *slot) {
    *slot = 35;
}

static void *foreign(void *unused) {
    (void)unused;
    visit(slots);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    volatile uint32_t *slot = &slots[1];
    (void)*slot;
    require_success(pthread_join(worker, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn respond(slot: *mut u32);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}
*/
