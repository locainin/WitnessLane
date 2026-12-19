// The first worker finishes before the second access

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t slots[3];
extern void visit(uint32_t *base);

static void require_success(int status) {
    if (status != 0) abort();
}

static void *foreign(void *unused) {
    (void)unused;
    visit(slots);
    return NULL;
}

static void *local(void *unused) {
    (void)unused;
    volatile uint32_t *slot = &slots[1];
    (void)*slot;
    return NULL;
}

int main(void) {
    pthread_t worker;
    require_success(pthread_create(&worker, NULL, foreign, NULL));
    require_success(pthread_join(worker, NULL));
    pthread_t reader;
    require_success(pthread_create(&reader, NULL, local, NULL));
    require_success(pthread_join(reader, NULL));
    return EXIT_SUCCESS;
}

// Rust code
/*
/// # Safety
/// The caller supplies three initialized elements and must synchronize conflicting accesses
#[unsafe(no_mangle)]
pub unsafe extern "C" fn visit(base: *mut u32) {
    // SAFETY: the first worker finishes before the second access
    unsafe {
        let slot = base.add(1);
        slot.write_volatile(slot.read_volatile().wrapping_add(1));
    }
}
*/
