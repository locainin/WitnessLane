// Hand off panorama cameras as the panorama crosses the zero degree seam
// Dependency path through east -> west -> south -> north -> east
// Release south before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t direction(uint32_t degrees);

static pthread_mutex_t east = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t north = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t west = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t south = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&east)); break;
        case 1: require_success(pthread_mutex_lock(&north)); break;
        case 2: require_success(pthread_mutex_lock(&west)); break;
        case 3: require_success(pthread_mutex_lock(&south)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&east)); break;
        case 1: require_success(pthread_mutex_unlock(&north)); break;
        case 2: require_success(pthread_mutex_unlock(&west)); break;
        case 3: require_success(pthread_mutex_unlock(&south)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {2, 0, 3, 1};
static const uint32_t previous[] = {2, 3, 0, 1};
static const uint32_t inputs[] = {150, 337, 250, 72};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Start with the previous assignments and transfer ownership as a group
    const uint32_t old = previous[slot];
    reserve(old);
    const uint32_t peer = direction(inputs[slot]);
    rendezvous();
    release(old);
    reserve(slot);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 3) {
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
    require_success(pthread_mutex_destroy(&east));
    require_success(pthread_mutex_destroy(&north));
    require_success(pthread_mutex_destroy(&west));
    require_success(pthread_mutex_destroy(&south));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn direction(degrees: u32) -> u32 {
    let angle = (degrees % 360 + 45) % 360;
    angle / 90
}
*/
