// Convert teaspoons and tablespoons into full quarter cups during a station change
// Dependency path through spice -> flour -> spice
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t cup_scoop(uint32_t measure);

static pthread_mutex_t spice = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t sauce = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t flour = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&spice)); break;
        case 1: require_success(pthread_mutex_lock(&sauce)); break;
        case 2: require_success(pthread_mutex_lock(&flour)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&spice)); break;
        case 1: require_success(pthread_mutex_unlock(&sauce)); break;
        case 2: require_success(pthread_mutex_unlock(&flour)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {2, 2, 0};
static const uint32_t previous[] = {2, 0, 1};
static const uint32_t inputs[] = {0x0801, 0x0902, 0x0103};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Start with the previous assignments and transfer ownership as a group
    const uint32_t old = previous[slot];
    reserve(old);
    const uint32_t peer = cup_scoop(inputs[slot]);
    rendezvous();
    release(old);
    reserve(slot);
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
    pthread_t jobs[3];
    uint32_t slots[3];
    require_success(pthread_barrier_init(&ready, NULL, 3));
    for (uint32_t i = 0; i < 3; ++i) {
        slots[i] = i;
        require_success(pthread_create(&jobs[i], NULL, process, &slots[i]));
    }
    for (int i = 0; i < 3; ++i) require_success(pthread_join(jobs[i], NULL));
    require_success(pthread_barrier_destroy(&ready));
    require_success(pthread_mutex_destroy(&spice));
    require_success(pthread_mutex_destroy(&sauce));
    require_success(pthread_mutex_destroy(&flour));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn cup_scoop(measure: u32) -> u32 {
    let tablespoons = measure >> 8;
    let teaspoons = measure & 255;
    (tablespoons * 3 + teaspoons) / 12
}
*/
