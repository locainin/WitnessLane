// INTENTIONAL UB: both threads access the same slot without ordering a write

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint16_t slots[3];
extern void visit(uint16_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *foreign(void *unused) {
    (void)unused;
    visit(slots);
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    volatile uint16_t *slot = &slots[1];
    *slot = 24;
    require_success(pthread_join(worker, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u16) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        let _ = slot.read_volatile();
    }
}
*/
