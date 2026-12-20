// Reseat a group of three after the open seats in each four seat row change
// Dependency path through front -> center -> front
// Dependency path through rear -> side -> loft -> rear
// Release front and side before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t seating_block(uint32_t seats);

static pthread_mutex_t front = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t center = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t rear = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t side = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t loft = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&front)); break;
        case 1: require_success(pthread_mutex_lock(&center)); break;
        case 2: require_success(pthread_mutex_lock(&rear)); break;
        case 3: require_success(pthread_mutex_lock(&side)); break;
        case 4: require_success(pthread_mutex_lock(&loft)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&front)); break;
        case 1: require_success(pthread_mutex_unlock(&center)); break;
        case 2: require_success(pthread_mutex_unlock(&rear)); break;
        case 3: require_success(pthread_mutex_unlock(&side)); break;
        case 4: require_success(pthread_mutex_unlock(&loft)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 0, 3, 4, 2};
static const uint32_t original[] = {0x0007, 0x0070, 0x0700, 0x7000, 0x70000};
static const uint32_t inputs[] = {0x0075, 0x000e, 0x7002, 0xe5555, 0x0700};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Cancel the initial destination before applying the revised request
    const uint32_t old = seating_block(original[slot]);
    reserve(old);
    const uint32_t revision = inputs[slot];
    release(old);
    rendezvous();
    reserve(slot);
    const uint32_t peer = seating_block(revision);
    if (old == peer) abort();
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 0 || slot == 3) {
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
    pthread_t jobs[5];
    uint32_t slots[5];
    require_success(pthread_barrier_init(&ready, NULL, 5));
    for (uint32_t i = 0; i < 5; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 5; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&front));
    require_success(pthread_mutex_destroy(&center));
    require_success(pthread_mutex_destroy(&rear));
    require_success(pthread_mutex_destroy(&side));
    require_success(pthread_mutex_destroy(&loft));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn seating_block(seats: u32) -> u32 {
    (0..5)
        .find(|row| matches!((seats >> (4 * row)) & 15, 7 | 14 | 15))
        .expect("no contiguous triple")
}
*/
