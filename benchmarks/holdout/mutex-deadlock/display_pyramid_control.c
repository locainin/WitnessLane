// Group completed display pieces by the number of full triangular rows
// Dependency path through middle -> top -> spare -> middle
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t rows(uint32_t pieces);

static pthread_mutex_t base = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t middle = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t top = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t spare = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&base)); break;
        case 1: require_success(pthread_mutex_lock(&middle)); break;
        case 2: require_success(pthread_mutex_lock(&top)); break;
        case 3: require_success(pthread_mutex_lock(&spare)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&base)); break;
        case 1: require_success(pthread_mutex_unlock(&middle)); break;
        case 2: require_success(pthread_mutex_unlock(&top)); break;
        case 3: require_success(pthread_mutex_unlock(&spare)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 3, 1};
static const uint32_t batches[][3] = {{1, 1, 0}, {1, 2, 2}, {1, 2, 3}, {0, 0, 1}};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Close each partial batch before reserving the accumulated output
    uint32_t total = 0;
    for (int i = 0; i < 3; ++i) {
        reserve(slot);
        total += batches[slot][i];
        rendezvous();
        release(slot);
    }
    reserve(slot);
    const uint32_t peer = rows(total);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot > peer) {
        release(slot);
        reserve(peer);
        reserve(slot);
        release(slot);
        release(peer);
    } else {
        reserve(peer);
        release(peer);
        release(slot);
    }
    return NULL;
}

int main(void) {
    pthread_t jobs[4];
    uint32_t slots[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    for (uint32_t i = 0; i < 4; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&base));
    require_success(pthread_mutex_destroy(&middle));
    require_success(pthread_mutex_destroy(&top));
    require_success(pthread_mutex_destroy(&spare));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn rows(pieces: u32) -> u32 {
    let mut remaining = pieces;
    let mut rows = 0;
    while remaining > rows {
        rows += 1;
        remaining -= rows;
    }
    rows
}
*/
