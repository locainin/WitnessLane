// Checkpointing after three completed batches requires both the journal and its index
// The writer and indexer each retain one lock while requesting the other

#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t seal_batch(uint32_t total, uint32_t batch);
extern void checkpoint_ready(void);

static pthread_mutex_t journal = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t index_lock = PTHREAD_MUTEX_INITIALIZER;

static void require_success(int status) {
    if (status != 0) abort();
}

static void *append_entries(void *unused) {
    (void)unused;
    uint32_t total = 0;
    for (uint32_t batch = 1; batch <= 3; ++batch) {
        require_success(pthread_mutex_lock(&journal));
        total = seal_batch(total, batch);
        require_success(pthread_mutex_unlock(&journal));
    }
    if (total != 6) abort();

    require_success(pthread_mutex_lock(&journal));
    checkpoint_ready();
    require_success(pthread_mutex_lock(&index_lock));
    require_success(pthread_mutex_unlock(&index_lock));
    require_success(pthread_mutex_unlock(&journal));
    return NULL;
}

static void *refresh_index(void *unused) {
    (void)unused;
    uint32_t total = 0;
    for (uint32_t batch = 1; batch <= 3; ++batch) {
        require_success(pthread_mutex_lock(&index_lock));
        total = seal_batch(total, batch * 2);
        require_success(pthread_mutex_unlock(&index_lock));
    }
    if (total != 12) abort();

    require_success(pthread_mutex_lock(&index_lock));
    checkpoint_ready();
    require_success(pthread_mutex_lock(&journal));
    require_success(pthread_mutex_unlock(&journal));
    require_success(pthread_mutex_unlock(&index_lock));
    return NULL;
}

int main(void) {
    pthread_t writer, indexer;
    require_success(pthread_create(&writer, NULL, append_entries, NULL));
    require_success(pthread_create(&indexer, NULL, refresh_index, NULL));
    require_success(pthread_join(writer, NULL));
    require_success(pthread_join(indexer, NULL));
    require_success(pthread_mutex_destroy(&journal));
    require_success(pthread_mutex_destroy(&index_lock));
    return EXIT_SUCCESS;
}

// Rust code
/*
use std::sync::Barrier;

static BOTH: Barrier = Barrier::new(2);

#[unsafe(no_mangle)]
pub extern "C" fn seal_batch(total: u32, batch: u32) -> u32 {
    // Each side owns only its own log until all three batches are complete
    BOTH.wait();
    total + batch
}

#[unsafe(no_mangle)]
pub extern "C" fn checkpoint_ready() {
    BOTH.wait();
}
*/
