// Select the smallest square tray that fits the completed tile batch
// Dependency path through single -> pair -> triple -> single
// Release single before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t tray(uint32_t tiles);

static pthread_mutex_t single = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pair = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t triple = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t quad = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&single)); break;
        case 1: require_success(pthread_mutex_lock(&pair)); break;
        case 2: require_success(pthread_mutex_lock(&triple)); break;
        case 3: require_success(pthread_mutex_lock(&quad)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&single)); break;
        case 1: require_success(pthread_mutex_unlock(&pair)); break;
        case 2: require_success(pthread_mutex_unlock(&triple)); break;
        case 3: require_success(pthread_mutex_unlock(&quad)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 0, 1};
static const uint32_t batches[][3] = {{1, 1, 2}, {3, 2, 3}, {0, 1, 0}, {1, 1, 1}};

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
    const uint32_t peer = tray(total);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 0) {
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
    pthread_t jobs[4];
    uint32_t slots[4];
    require_success(pthread_barrier_init(&ready, NULL, 4));
    for (uint32_t i = 0; i < 4; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 4; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&single));
    require_success(pthread_mutex_destroy(&pair));
    require_success(pthread_mutex_destroy(&triple));
    require_success(pthread_mutex_destroy(&quad));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn tray(tiles: u32) -> u32 {
    let side = (1..=4).find(|n| n * n >= tiles).expect("batch too large");
    side - 1
}
*/
