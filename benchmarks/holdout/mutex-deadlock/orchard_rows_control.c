// Follow the steepest downhill axis of each orchard plot to its drainage row
// Dependency path through north -> west -> north
// Release west before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t downhill(uint32_t terrain);

static pthread_mutex_t east = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t north = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t west = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t south = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t ditch = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t drain = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t hose = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pump = PTHREAD_MUTEX_INITIALIZER;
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
        case 4: require_success(pthread_mutex_lock(&ditch)); break;
        case 5: require_success(pthread_mutex_lock(&drain)); break;
        case 6: require_success(pthread_mutex_lock(&hose)); break;
        case 7: require_success(pthread_mutex_lock(&pump)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&east)); break;
        case 1: require_success(pthread_mutex_unlock(&north)); break;
        case 2: require_success(pthread_mutex_unlock(&west)); break;
        case 3: require_success(pthread_mutex_unlock(&south)); break;
        case 4: require_success(pthread_mutex_unlock(&ditch)); break;
        case 5: require_success(pthread_mutex_unlock(&drain)); break;
        case 6: require_success(pthread_mutex_unlock(&hose)); break;
        case 7: require_success(pthread_mutex_unlock(&pump)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {2, 2, 1, 1};
static const uint32_t inputs[] = {0x0108, 0x0207, 0x080f, 0x090c};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Keep the private work area reserved across the peer request
    const uint32_t area = slot + 4;
    reserve(area);
    rendezvous();
    reserve(slot);
    const uint32_t peer = downhill(inputs[slot]);
    if (peer != expected[slot]) abort();
    rendezvous();

    if (slot == 2) {
        release(slot);
        reserve(peer);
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
    require_success(pthread_mutex_destroy(&ditch));
    require_success(pthread_mutex_destroy(&drain));
    require_success(pthread_mutex_destroy(&hose));
    require_success(pthread_mutex_destroy(&pump));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn downhill(terrain: u32) -> u32 {
    let x = ((terrain >> 8) & 255) as i32 - 8;
    let y = (terrain & 255) as i32 - 8;
    if x.abs() >= y.abs() {
        if x >= 0 { 0 } else { 2 }
    } else if y >= 0 {
        1
    } else {
        3
    }
}
*/
