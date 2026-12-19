// The parent reads the callback result only after joining the writer

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

static uint32_t payload;
extern void fill(uint32_t *slot);

void commit(uint32_t *slot) {
    *slot += 1;
}

static void *writer(void *unused) {
    (void)unused;
    fill(&payload);
    return NULL;
}

int main(void) {
    pthread_t worker;
    if (pthread_create(&worker, NULL, writer, NULL) != 0) abort();
    if (pthread_join(worker, NULL) != 0) abort();
    if (payload != 41) abort();
    return EXIT_SUCCESS;
}

// Rust code
/*
unsafe extern "C" {
    fn commit(slot: *mut u32);
}

/// # Safety
/// The worker owns the live payload until the callback publishes it
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fill(slot: *mut u32) {
    // SAFETY: the parent waits for publication before reading the payload
    unsafe {
        slot.write(40);
        commit(slot);
    }
}
*/
