// Select a bicycle frame after subtracting the rider’s required clearance
// Dependency path through small -> medium -> small
// Reacquire descending pairs in increasing order

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t frame_size(uint32_t fitting);

static pthread_mutex_t small = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t medium = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t large = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t seat = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t brake = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pedal = PTHREAD_MUTEX_INITIALIZER;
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
        case 0: require_success(pthread_mutex_lock(&small)); break;
        case 1: require_success(pthread_mutex_lock(&medium)); break;
        case 2: require_success(pthread_mutex_lock(&large)); break;
        case 3: require_success(pthread_mutex_lock(&seat)); break;
        case 4: require_success(pthread_mutex_lock(&brake)); break;
        case 5: require_success(pthread_mutex_lock(&pedal)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&small)); break;
        case 1: require_success(pthread_mutex_unlock(&medium)); break;
        case 2: require_success(pthread_mutex_unlock(&large)); break;
        case 3: require_success(pthread_mutex_unlock(&seat)); break;
        case 4: require_success(pthread_mutex_unlock(&brake)); break;
        case 5: require_success(pthread_mutex_unlock(&pedal)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 0, 0};
static const uint32_t inputs[] = {0x5004, 0x4502, 0x4907};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Keep the private work area reserved across the peer request
    const uint32_t area = slot + 3;
    reserve(area);
    rendezvous();
    reserve(slot);
    const uint32_t peer = frame_size(inputs[slot]);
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
    release(area);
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
    require_success(pthread_mutex_destroy(&small));
    require_success(pthread_mutex_destroy(&medium));
    require_success(pthread_mutex_destroy(&large));
    require_success(pthread_mutex_destroy(&seat));
    require_success(pthread_mutex_destroy(&brake));
    require_success(pthread_mutex_destroy(&pedal));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn frame_size(fitting: u32) -> u32 {
    let height = fitting >> 8;
    let margin = fitting & 255;
    assert!(height > margin);
    match height - margin {
        0..=71 => 0,
        72..=81 => 1,
        _ => 2,
    }
}
*/
