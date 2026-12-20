// Reassign a lift call after a passenger changes the destination floor
// Dependency path through street -> mezzanine -> street
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t nearest_lift(uint32_t floor);

static pthread_mutex_t lobby = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t street = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t mezzanine = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t roof = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&lobby)); break;
        case 1: require_success(pthread_mutex_lock(&street)); break;
        case 2: require_success(pthread_mutex_lock(&mezzanine)); break;
        case 3: require_success(pthread_mutex_lock(&roof)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&lobby)); break;
        case 1: require_success(pthread_mutex_unlock(&street)); break;
        case 2: require_success(pthread_mutex_unlock(&mezzanine)); break;
        case 3: require_success(pthread_mutex_unlock(&roof)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {3, 2, 1, 2};
static const uint32_t original[] = {0, 15, 8, 3};
static const uint32_t inputs[] = {15, 10, 4, 9};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Cancel the initial destination before applying the revised request
    const uint32_t old = nearest_lift(original[slot]);
    reserve(old);
    const uint32_t revision = inputs[slot];
    release(old);
    rendezvous();
    reserve(slot);
    const uint32_t peer = nearest_lift(revision);
    if (old == peer) abort();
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
    require_success(pthread_mutex_destroy(&lobby));
    require_success(pthread_mutex_destroy(&street));
    require_success(pthread_mutex_destroy(&mezzanine));
    require_success(pthread_mutex_destroy(&roof));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn nearest_lift(floor: u32) -> u32 {
    let cars = [0, 4, 9, 15];
    cars.windows(2)
        .position(|pair| floor <= (pair[0] + pair[1]) / 2)
        .unwrap_or(3) as u32
}
*/
