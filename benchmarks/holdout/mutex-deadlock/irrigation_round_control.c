// Relay a water request to the last reachable bed after accounting for channel losses
// Dependency path through fern -> herb -> corn -> pea -> bean -> leek -> fern
// Release bean before following the dependency

#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t last_bed(uint32_t liters);

static pthread_mutex_t fern = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t herb = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t corn = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t pea = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t bean = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t leek = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t ready;
static _Atomic uint32_t board[6];

static void require_success(int status) {
    if (status != 0) abort();
}

static void rendezvous(void) {
    int status = pthread_barrier_wait(&ready);
    if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
}

static void reserve(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_lock(&fern)); break;
        case 1: require_success(pthread_mutex_lock(&herb)); break;
        case 2: require_success(pthread_mutex_lock(&corn)); break;
        case 3: require_success(pthread_mutex_lock(&pea)); break;
        case 4: require_success(pthread_mutex_lock(&bean)); break;
        case 5: require_success(pthread_mutex_lock(&leek)); break;
        default: abort();
    }
}

static void release(uint32_t slot) {
    switch (slot) {
        case 0: require_success(pthread_mutex_unlock(&fern)); break;
        case 1: require_success(pthread_mutex_unlock(&herb)); break;
        case 2: require_success(pthread_mutex_unlock(&corn)); break;
        case 3: require_success(pthread_mutex_unlock(&pea)); break;
        case 4: require_success(pthread_mutex_unlock(&bean)); break;
        case 5: require_success(pthread_mutex_unlock(&leek)); break;
        default: abort();
    }
}

static const uint32_t expected[] = {1, 2, 3, 4, 5, 0};
static const uint32_t publisher[] = {1, 0, 3, 2, 5, 4};
static const uint32_t inputs[] = {8, 6, 18, 11, 2, 26};

static void *process(void *argument) {
    const uint32_t slot = *(const uint32_t *)argument;

    // Publish one route per slot before consuming another worker’s route
    reserve(slot);
    atomic_store(&board[slot], last_bed(inputs[slot]));
    rendezvous();
    const uint32_t owner = publisher[slot];
    const uint32_t peer = atomic_load(&board[owner]);
    if (peer != expected[slot]) abort();

    if (slot == 4) {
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
    require_success(pthread_mutex_destroy(&fern));
    require_success(pthread_mutex_destroy(&herb));
    require_success(pthread_mutex_destroy(&corn));
    require_success(pthread_mutex_destroy(&pea));
    require_success(pthread_mutex_destroy(&bean));
    require_success(pthread_mutex_destroy(&leek));
    return EXIT_SUCCESS;
}

// Rust code
/*
#[unsafe(no_mangle)]
pub extern "C" fn last_bed(liters: u32) -> u32 {
    let losses = [2, 4, 1, 3, 8, 5];
    let mut water = liters;
    let mut bed = 0;
    for (i, loss) in losses.into_iter().enumerate() {
        if water < loss {
            break;
        }
        water -= loss;
        bed = i as u32;
    }
    bed
}
*/
