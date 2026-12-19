// Distribute the final partial hopper from each harvest among six grain silos
// Dependency path through rye -> wheat -> rye
// Dependency path through barley -> maize -> barley
// Dependency path through oats -> millet -> oats
// Release rye and maize and millet before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t silo(uint32_t bags);

static pthread_mutex_t rye = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t wheat = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t barley = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t maize = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t oats = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t millet = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&rye)); break;
        case 1: require_success(pthread_mutex_lock(&wheat)); break;
        case 2: require_success(pthread_mutex_lock(&barley)); break;
        case 3: require_success(pthread_mutex_lock(&maize)); break;
        case 4: require_success(pthread_mutex_lock(&oats)); break;
        case 5: require_success(pthread_mutex_lock(&millet)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&rye)); break;
        case 1: require_success(pthread_mutex_unlock(&wheat)); break;
        case 2: require_success(pthread_mutex_unlock(&barley)); break;
        case 3: require_success(pthread_mutex_unlock(&maize)); break;
        case 4: require_success(pthread_mutex_unlock(&oats)); break;
        case 5: require_success(pthread_mutex_unlock(&millet)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 0, 3, 2, 5, 4};
static const uint32_t batches[][3] = {{5, 8, 1}, {2, 3, 2}, {6, 5, 5}, {2, 3, 10}, {7, 5, 6}, {2, 3, 6}};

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
    const uint32_t peer = silo(total);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 0 || slot == 3 || slot == 5) {
        release(slot);
        reserve(peer);
        release(peer);
    } else {
        reserve(peer);
        release(peer);
        release(slot);
    }
    return NULL;
}

int main(void) {
    pthread_t jobs[6];
    uint32_t slots[6];
    require_success(pthread_barrier_init(&ready, NULL, 6));
    for (uint32_t i = 0; i < 6; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 6; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&rye));
    require_success(pthread_mutex_destroy(&wheat));
    require_success(pthread_mutex_destroy(&barley));
    require_success(pthread_mutex_destroy(&maize));
    require_success(pthread_mutex_destroy(&oats));
    require_success(pthread_mutex_destroy(&millet));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn silo(bags: u32) -> u32 {
    match bags % 6 {
        0 => 5,
        remaining => remaining - 1,
    }
}
*/
