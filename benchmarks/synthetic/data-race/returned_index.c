// INTENTIONAL UB: both threads access the same slot without ordering a write

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint8_t slots[3];
extern void visit(uint8_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

void respond(uint8_t *slot) {
    (void)*(volatile uint8_t *)slot;
}

static void *foreign(void *unused) {
    (void)unused;
    visit(slots);
    return NULL;
}

static void *local(void *unused) {
    (void)unused;
    volatile uint8_t *slot = &slots[1];
    *slot = *slot + 2;
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    pthread_t reader;
    require_success(pthread_create(&reader, NULL, local, NULL));
    require_success(pthread_join(worker, NULL));
    require_success(pthread_join(reader, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn respond(slot: *mut u8);
}

/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u8) {
    // INTENTIONAL UB: both threads access the same slot without ordering a write
    unsafe {
        let slot = base.add(1);
        respond(slot);
    }
}
*/
